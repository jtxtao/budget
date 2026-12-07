/**
 * The built server, end to end, the way Claude Desktop runs it.
 *
 * Jest covers `src/mcp/` — the figures, the presentation, the narrowing of the
 * file. What only this can check is the artefact: that the bundle starts under
 * plain Node, speaks MCP over stdio, finds a books file, lists its tools as
 * read-only, answers every one of them, keeps secrets in the file out of every
 * answer, leaves the file untouched, and carries no account-server code.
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
  console.log("MCP smoke test passed.");
}

main().catch((error) => {
  console.error(`MCP smoke test FAILED: ${error.message}`);
  process.exit(1);
});
