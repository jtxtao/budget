/**
 * The web connector end to end, with Supabase played by an in-memory stand-in.
 *
 * The relay (`api/_lib/relay.js`) is run as Vercel runs it, behind a plain
 * HTTP server, and driven with the MCP SDK's own Streamable HTTP client, the
 * way Claude connects to it. The tab is `src/connector/responder.js`, compiled
 * just far enough to run in Node, over the dev household. Between them, a fake
 * Supabase whose Realtime keeps each person's channel to themselves — the job
 * the RLS policies in `supabase/schema.sql` do for real — and whose auth knows
 * two tokens.
 *
 * What only this can check: that the sign-in challenge points Claude at the
 * OAuth server, that a call with no tab open says so instead of hanging, that
 * a tab answers with the app's own figures, that changes are refused until the
 * household switches them on and land once when they are, that with two tabs
 * present only one answers, and that one person's token never reaches another
 * person's tab.
 *
 * Run by `npm run connector:smoke`. Exits non-zero on any failure, naming it.
 */
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { createRelayHandler, createResourceMetadataHandler, NO_TAB } = require("../api/_lib/relay");

const root = path.resolve(__dirname, "..");
const ENV = { SUPABASE_URL: "https://example-ref.supabase.co", SUPABASE_ANON_KEY: "anon-key", CANOPY_PUBLIC_URL: "" };
const TOKENS = { "token-jt": "user-jt", "token-other": "user-other" };

// ---------------------------------------------------------------------------
// A Supabase stand-in: auth that knows two tokens, and Realtime channels where
// a topic is joinable only by the person it is named for.

function createBus() {
  const channels = new Set();
  const presence = new Map(); // topic -> Map(key -> meta)

  function presenceState(topic) {
    return Object.fromEntries([...(presence.get(topic) ?? new Map())].map(([key, meta]) => [key, [meta]]));
  }
  function announcePresence(topic) {
    for (const channel of channels) if (channel.topic === topic && channel.joined) channel.emit("presence", "sync", {});
  }

  function createClient(_url, _key, options) {
    let token = /Bearer (.+)/.exec(options?.global?.headers?.Authorization ?? "")?.[1] ?? null;
    const mine = new Set();

    function channel(topic, { config = {} } = {}) {
      const handlers = [];
      const presenceKey = config.presence?.key ?? null;
      const ch = {
        topic,
        joined: false,
        on(type, filter, handler) {
          handlers.push({ type, event: filter.event, handler });
          return ch;
        },
        emit(type, event, payload) {
          for (const h of handlers) if (h.type === type && h.event === event) h.handler(payload);
        },
        subscribe(callback) {
          setImmediate(() => {
            // The RLS rule: `canopy-mcp:<auth.uid()>` and nothing else.
            if (topic !== `canopy-mcp:${TOKENS[token]}`) return callback("CHANNEL_ERROR");
            ch.joined = true;
            callback("SUBSCRIBED");
            ch.emit("presence", "sync", {});
          });
          return ch;
        },
        track(meta) {
          if (!presence.has(topic)) presence.set(topic, new Map());
          presence.get(topic).set(presenceKey, meta);
          ch.tracked = true;
          announcePresence(topic);
        },
        untrack() {
          presence.get(topic)?.delete(presenceKey);
          announcePresence(topic);
        },
        presenceState: () => presenceState(topic),
        async send({ event, payload }) {
          for (const other of channels) {
            if (other !== ch && other.topic === topic && other.joined) {
              setImmediate(() => other.emit("broadcast", event, { payload: JSON.parse(JSON.stringify(payload)) }));
            }
          }
          return "ok";
        },
      };
      channels.add(ch);
      mine.add(ch);
      return ch;
    }

    function removeChannel(ch) {
      if (ch.tracked) ch.untrack();
      ch.joined = false;
      channels.delete(ch);
      mine.delete(ch);
      return Promise.resolve("ok");
    }

    return {
      auth: {
        async getUser(t) {
          return TOKENS[t] ? { data: { user: { id: TOKENS[t] } }, error: null } : { data: { user: null }, error: { message: "bad token" } };
        },
      },
      realtime: {
        setAuth(t) {
          token = t;
        },
      },
      channel,
      removeChannel,
      removeAllChannels() {
        for (const ch of [...mine]) removeChannel(ch);
      },
    };
  }

  return { createClient };
}

// ---------------------------------------------------------------------------

/** The tab's code and the dev household, compiled just far enough to run. */
async function loadTab(dir) {
  const entry = path.join(dir, "entry.js");
  fs.writeFileSync(
    entry,
    `export { createResponder } from ${JSON.stringify(path.join(root, "src/connector/responder.js"))};\n` +
      `export { demoBooks } from ${JSON.stringify(path.join(root, "src/devSeed.js"))};\n`
  );
  const outfile = path.join(dir, "tab.cjs");
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    loader: { ".js": "jsx" },
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "stub-supabase",
        setup(build) {
          build.onResolve({ filter: /supabaseClient(\.js)?$/ }, () => ({ path: path.join(root, "mcp", "supabaseStub.js") }));
        },
      },
    ],
    logLevel: "error",
  });
  return require(outfile);
}

/** One open tab: its books in memory, its two switches, a count of changes. */
function openTab(tab, bus, { deviceId, token = "token-jt", allowWrites = false, books }) {
  const state = { documents: books, allowWrites, applied: 0 };
  const supabase = bus.createClient("", "", { global: { headers: { Authorization: `Bearer ${token}` } } });
  const responder = tab.createResponder({
    supabase,
    userId: TOKENS[token],
    deviceId,
    getContext: () => ({ documents: state.documents, today: "2026-12-21", allowWrites: state.allowWrites, canWrite: true, books: "Home" }),
    apply(write) {
      state.applied += 1;
      state.documents = { ...state.documents, ...write };
      return { ok: true };
    },
  });
  return { state, responder };
}

function serve(bus) {
  const relay = createRelayHandler({ createClient: bus.createClient, env: ENV, timing: { presence: 400, answer: 4000 } });
  const metadata = createResourceMetadataHandler({ env: ENV });
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/.well-known/oauth-protected-resource")) return metadata(req, res);
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      req.body = raw ? JSON.parse(raw) : undefined;
      relay(req, res).catch((error) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function connect(base, token) {
  const client = new Client({ name: "connector-smoke", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/api/mcp", base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  return client;
}

const json = (result) => JSON.parse(result.content[0].text);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canopy-connector-smoke-"));
  const tab = await loadTab(dir);
  const bus = createBus();
  const server = await serve(bus);
  const base = `http://127.0.0.1:${server.address().port}`;
  // As a deployment would name itself; on Vercel the forwarded headers do it.
  ENV.CANOPY_PUBLIC_URL = base;
  const tabs = [];

  try {
    // Signing in: no token is a challenge that names where to sign in.
    const bare = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.strictEqual(bare.status, 401, "a call with no token was let in");
    const challenge = bare.headers.get("www-authenticate") ?? "";
    assert(challenge.includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/api/mcp"`), `bad challenge: ${challenge}`);
    const metadata = await (await fetch(`${base}/.well-known/oauth-protected-resource/api/mcp`)).json();
    assert.deepStrictEqual(metadata.authorization_servers, [`${ENV.SUPABASE_URL}/auth/v1`], "sign-in does not point at the OAuth server");
    const forged = await fetch(`${base}/api/mcp`, { method: "POST", headers: { Authorization: "Bearer forged" } });
    assert.strictEqual(forged.status, 401, "an unknown token was let in");
    console.log("  ok  sign-in challenge and metadata");

    const client = await connect(base, "token-jt");
    const { tools } = await client.listTools();
    assert.strictEqual(tools.length, 26, `expected 26 tools, got ${tools.length}`);
    assert(tools.filter((t) => t.annotations.readOnlyHint === false).length === 10, "the write tools are not marked as writes");

    // No tab open: a sentence, not a hang.
    const started = Date.now();
    const lonely = await client.callTool({ name: "books_overview", arguments: {} });
    assert.strictEqual(lonely.isError, true);
    assert.strictEqual(lonely.content[0].text, NO_TAB);
    assert(Date.now() - started < 3000, "a call with no tab took too long to say so");
    console.log("  ok  no tab open");

    const books = tab.demoBooks();
    const first = openTab(tab, bus, { deviceId: "tab-a", books });
    tabs.push(first);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const overview = await client.callTool({ name: "books_overview", arguments: {} });
    assert(!overview.isError, overview.content[0].text);
    assert.strictEqual(json(overview).counts.transactions, books.transactions.length, "the tab answered with the wrong books");
    console.log("  ok  read through the tab");

    const accountId = books.accounts.find((a) => a.scope === "on-budget").id;
    const add = { kind: "outflow", amount: "4.20", accountId, budgetId: books.budgets[0].id, payee: "Connector Smoke Cafe" };
    const refused = await client.callTool({ name: "add_transaction", arguments: add });
    assert.strictEqual(refused.isError, true, "a change went through with changes switched off");
    assert.match(refused.content[0].text, /Let Claude make changes/);
    assert.strictEqual(first.state.applied, 0);

    first.state.allowWrites = true;
    // A second tab, on another device, also present: only one may answer.
    const second = openTab(tab, bus, { deviceId: "tab-b", books, allowWrites: true });
    tabs.push(second);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const applied = await client.callTool({ name: "add_transaction", arguments: add });
    assert(!applied.isError, applied.content[0].text);
    assert.strictEqual(json(applied).status, "applied");
    assert.strictEqual(first.state.applied + second.state.applied, 1, "the change was applied more than once");
    const answering = first.state.applied ? first : second;
    assert.strictEqual(answering.state.documents.transactions.length, books.transactions.length + 1);

    const found = await client.callTool({ name: "transactions", arguments: { payee: "Connector Smoke Cafe" } });
    assert.strictEqual(json(found).total, 1, "the change was not read back");
    console.log("  ok  writes: refused while off, applied once while on, read back");

    // Another person's token reaches only their own (empty) channel.
    const stranger = await connect(base, "token-other");
    const theirs = await stranger.callTool({ name: "books_overview", arguments: {} });
    assert.strictEqual(theirs.isError, true, "another person's token reached this tab");
    assert.strictEqual(first.state.applied + second.state.applied, 1);
    await stranger.close();
    console.log("  ok  one person's token never reaches another's tab");

    await client.close();
  } finally {
    for (const { responder } of tabs) responder.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("Connector smoke test passed.");
}

main().catch((error) => {
  console.error(`Connector smoke test FAILED: ${error.stack || error.message}`);
  process.exit(1);
});
