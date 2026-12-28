/**
 * The built server, end to end, the way Claude Desktop runs it.
 *
 * Jest covers `src/mcp/` — the figures, the presentation, the narrowing of the
 * file. What only this can check is the artefact: that the bundle starts under
 * plain Node, speaks MCP over stdio, finds a books file, lists its tools as
 * read-only, answers every one of them, keeps secrets in the file out of every
 * answer, leaves the file untouched, and carries no account-server code.
 *
 * Then the same bundle with writes switched on (`writes()`): the write tools
 * are listed and marked as such, a dry run and an unconfirmed delete leave the
 * file alone, a real change lands in the file and is read back by the read
 * tools, every other key in the file survives byte for byte, a backup is taken,
 * and an open desktop app (a lock naming a live process) is refused.
 *
 * Run by `npm run mcp:smoke` (which builds first). Exits non-zero on any
 * failure, naming it.
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const root = path.resolve(__dirname, "..");
const server = path.join(__dirname, "dist", "server.cjs");
const SECRET = "sk-ant-smoke-test-secret";

/** The dev household, out of `src/devSeed.js`, compiled just far enough to call. */
function demoBooks(dir) {
  const outfile = path.join(dir, "devSeed.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(root, "src", "devSeed.js")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    loader: { ".js": "jsx" },
  });
  return require(outfile).demoBooks();
}

/** A books file shaped like the shell's: local books, an account cache, secrets. */
function writeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canopy-mcp-smoke-"));
  const books = demoBooks(dir);
  const data = { ...books };
  for (const [key, value] of Object.entries(books)) data[`hb:user-1111:house-2222:${key}`] = value;
  data.assistConfig = { provider: "anthropic", anthropic: { apiKey: SECRET } };
  data.booksKey = SECRET;
  data["hb:user-1111:house-2222:booksKey"] = SECRET;

  const file = path.join(dir, "books.json");
  fs.writeFileSync(file, JSON.stringify({ app: "canopy-budget", schema: 1, data }, null, 2));
  return file;
}

function keysIn(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => keysIn(item, found));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      keysIn(item, found);
    }
  }
  return found;
}

async function main() {
  const bundle = fs.readFileSync(server, "utf8");
  for (const trace of ["@supabase", "supabase-js", "supabase.co", "GoTrueClient"]) {
    assert(!bundle.includes(trace), `the bundle contains "${trace}"`);
  }

  const file = writeFixture();
  const mtime = fs.statSync(file).mtimeMs;

  const client = new Client({ name: "canopy-smoke", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: { ...process.env, CANOPY_BOOKS: file },
      stderr: "inherit",
    })
  );

  try {
    const { tools } = await client.listTools();
    assert(tools.length >= 16, `expected at least 16 tools, got ${tools.length}`);
    for (const tool of tools) {
      assert.strictEqual(tool.annotations?.readOnlyHint, true, `${tool.name} is not marked read-only`);
      assert(tool.inputSchema?.properties?.books, `${tool.name} cannot choose which books`);
    }

    // Two sets of books in the file: the overview lists them rather than guessing…
    const overview = await client.callTool({ name: "books_overview", arguments: {} });
    const listed = JSON.parse(overview.content[0].text);
    assert.deepStrictEqual(
      listed.books.map((b) => b.id),
      ["local", "user-1111:house-2222"],
      "the overview did not list both sets of books"
    );
    // …and every other tool refuses until one is chosen.
    const ambiguous = await client.callTool({ name: "envelopes", arguments: {} });
    assert.strictEqual(ambiguous.isError, true, "an ambiguous call was answered");

    const budgetId = JSON.parse(
      (await client.callTool({ name: "list_categories", arguments: { books: "local" } })).content[0].text
    ).categories[0].id;
    assert(budgetId, "list_categories returned no category id");

    for (const tool of tools) {
      const args = { books: "local", ...(tool.name === "category_trend" ? { budgetId } : {}) };
      const started = Date.now();
      const result = await client.callTool({ name: tool.name, arguments: args });
      const text = result.content[0].text;
      assert(!result.isError, `${tool.name} failed: ${text}`);
      assert(!text.includes(SECRET), `${tool.name} leaked a secret from the file`);
      const parsed = JSON.parse(text);
      const units = [...keysIn(parsed)].filter((k) => /(cents|bps)$/i.test(k));
      assert.deepStrictEqual(units, [], `${tool.name} left raw units: ${units.join(", ")}`);
      console.log(
        `  ok  ${tool.name.padEnd(18)} ${String(text.length).padStart(6)} chars  ${Date.now() - started} ms`
      );
    }

    const prompts = await client.listPrompts();
    assert(prompts.prompts.some((p) => p.name === "monthly_review"), "monthly_review is missing");
    await client.getPrompt({ name: "monthly_review", arguments: { period: "2026-03" } });

    const bad = await client.callTool({ name: "envelopes", arguments: { books: "local", period: "nope" } });
    assert.strictEqual(bad.isError, true, "a bad argument was not refused");
  } finally {
    await client.close();
  }

  assert.strictEqual(fs.statSync(file).mtimeMs, mtime, "the books file was modified");
  console.log("MCP read-only smoke test passed.");

  await writes();
  console.log("MCP smoke test passed.");
}

async function connect(file, env) {
  const client = new Client({ name: "canopy-smoke", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: { ...process.env, CANOPY_BOOKS: file, ...env },
      stderr: "inherit",
    })
  );
  return client;
}

const json = (result) => JSON.parse(result.content[0].text);

async function writes() {
  const file = writeFixture();
  const dir = path.dirname(file);
  const original = JSON.parse(fs.readFileSync(file, "utf8")).data;
  const client = await connect(file, { CANOPY_ALLOW_WRITES: "true" });

  try {
    const instructions = client.getInstructions() ?? "";
    assert(!/Read-only|Nothing here can change/.test(instructions), "the instructions still say read-only");
    assert(/dryRun/.test(instructions), "the write instructions are missing");

    const { tools } = await client.listTools();
    const writing = tools.filter((tool) => tool.annotations?.readOnlyHint === false);
    assert(writing.length >= 10, `expected the write tools, got ${writing.length}`);
    assert(writing.some((t) => t.name === "add_transaction"), "add_transaction is not listed");

    const call = (name, args) => client.callTool({ name, arguments: { books: "local", ...args } });
    const accountId = json(await call("list_accounts")).rows.find((r) => r.scope === "on-budget").accountId;
    const budgetId = json(await call("list_categories")).categories[0].id;
    const mtime = () => fs.statSync(file).mtimeMs;
    const before = mtime();

    const args = { kind: "outflow", amount: "12.34", accountId, budgetId, payee: "Smoke Test Shop" };
    const preview = await call("add_transaction", { ...args, dryRun: true });
    assert(!preview.isError, `the dry run failed: ${preview.content[0].text}`);
    assert.strictEqual(json(preview).status, "preview");
    assert.strictEqual(mtime(), before, "a dry run wrote the file");

    // An account's cached books are never written, whatever is asked.
    const synced = await client.callTool({
      name: "add_transaction",
      arguments: { ...args, books: "user-1111:house-2222" },
    });
    assert.strictEqual(synced.isError, true, "a synced account's cache was written");

    const applied = await call("add_transaction", args);
    assert(!applied.isError, `the write failed: ${applied.content[0].text}`);
    const result = json(applied);
    assert.strictEqual(result.status, "applied");
    assert(result.backup && fs.existsSync(result.backup), "no backup was taken");
    assert(!fs.readFileSync(result.backup, "utf8").includes("hb:user-1111"), "the backup copied an account cache");

    const after = JSON.parse(fs.readFileSync(file, "utf8")).data;
    for (const [key, value] of Object.entries(original)) {
      if (key === "transactions" || key === "payees") continue;
      assert.deepStrictEqual(after[key], value, `${key} changed though nothing asked it to`);
    }
    assert.strictEqual(after.transactions.length, original.transactions.length + 1, "the transaction did not land");
    assert.strictEqual(after.booksKey, SECRET, "a secret in the file was lost");

    const found = json(await call("transactions", { payee: "Smoke Test Shop" }));
    assert.strictEqual(found.total, 1, "the read tools did not see the change");

    const id = result.ids[result.ids.length - 1];
    const stamp = mtime();
    const unconfirmed = await call("delete_transaction", { id });
    assert.strictEqual(json(unconfirmed).status, "needs confirm");
    assert.strictEqual(mtime(), stamp, "an unconfirmed delete wrote the file");

    // The desktop app open over the same file: a lock naming a live process.
    fs.writeFileSync(path.join(dir, "books.lock"), JSON.stringify({ pid: process.pid }));
    const refused = await call("delete_transaction", { id, confirm: true });
    assert.strictEqual(refused.isError, true, "a write went ahead while the app had the books open");
    assert.match(refused.content[0].text, /Close the app/);
    fs.rmSync(path.join(dir, "books.lock"));

    const deleted = await call("delete_transaction", { id, confirm: true });
    assert(!deleted.isError, `the delete failed: ${deleted.content[0].text}`);
    const final = JSON.parse(fs.readFileSync(file, "utf8")).data;
    assert.strictEqual(final.transactions.length, original.transactions.length, "the delete did not land");
    console.log("  ok  writes: preview, apply, read back, lock, confirm, delete");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`MCP smoke test FAILED: ${error.message}`);
  process.exit(1);
});
