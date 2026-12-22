/**
 * The web connector's relay: a remote MCP server that holds no books.
 *
 * The web app's books are sealed on the server under a key that never leaves
 * the household's browser (`.claude/ACCOUNTS.md`), so nothing here can read
 * them, and nothing here tries. Claude signs in through Supabase's OAuth 2.1
 * server as the household member; each tool call is passed over a private
 * Realtime channel (`canopy-mcp:<user id>`) to the one open tab that answers
 * for that person (`src/connector/responder.js`), and its answer is passed
 * back. The tab runs the same tools as the desktop server, over the books it
 * already has unsealed.
 *
 * So this is the app's first server, and it is deliberately thin:
 *
 *   - **No secret of its own.** The anon key (public by design) and the
 *     caller's own access token: the channel is joined *as that person*, and
 *     the channel's RLS policies (`supabase/schema.sql`) are what keep one
 *     person's requests off another's.
 *   - **No state.** Every request is stateless Streamable HTTP; every call
 *     opens the channel, asks, and closes it.
 *   - **Nothing stored.** Requests and answers travel as Realtime broadcasts,
 *     which are not persisted. They do pass through Supabase's Realtime
 *     service in the clear on their way to Claude, which is where they are
 *     going anyway.
 *
 * Everything that touches the network is injected (`createClient`), so the
 * smoke test can run the whole relay against an in-memory channel.
 */
const { randomUUID } = require("crypto");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const manifest = require("./connector.json");

const VERSION = "0.1.0";

/** How long a tab has to say it is there, and then to answer. */
const PRESENCE_WAIT_MS = 2500;
const ANSWER_WAIT_MS = 20000;

const NO_TAB =
  "Canopy Budget isn't open anywhere that can answer. Open it in a browser, unlock your books, and make sure the Claude connector is on in Settings, then try again.";

function supabaseSettings(env = process.env) {
  const url = (env.SUPABASE_URL || env.REACT_APP_SUPABASE_URL || "").replace(/\/+$/, "");
  const anonKey = env.SUPABASE_ANON_KEY || env.REACT_APP_SUPABASE_ANON_KEY || "";
  return { url, anonKey };
}

/** `https://host`, as the caller reached us. */
function originOf(req, env = process.env) {
  if (env.CANOPY_PUBLIC_URL) return env.CANOPY_PUBLIC_URL.replace(/\/+$/, "");
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${String(proto).split(",")[0]}://${String(host).split(",")[0]}`;
}

const resourceMetadataUrl = (req, env) => `${originOf(req, env)}/.well-known/oauth-protected-resource/api/mcp`;

/** RFC 9728 protected resource metadata: where Claude goes to sign in. */
function protectedResource(req, env = process.env) {
  const { url } = supabaseSettings(env);
  return {
    resource: `${originOf(req, env)}/api/mcp`,
    authorization_servers: [`${url}/auth/v1`],
    bearer_methods_supported: ["header"],
    resource_name: "Canopy Budget",
  };
}

function bearer(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

function unauthorized(req, res, env, description) {
  res.statusCode = 401;
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${resourceMetadataUrl(req, env)}"${description ? `, error="invalid_token", error_description="${description}"` : ""}`
  );
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: "unauthorized", error_description: description || "Sign in to use Canopy Budget." }));
}

function text(message, isError = false) {
  return { content: [{ type: "text", text: message }], ...(isError ? { isError: true } : {}) };
}

/** Resolve when `promise` does, or with `fallback` after `ms`. */
function within(ms, promise, fallback) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]);
}

/**
 * Ask the tab. Opens the person's channel, waits for a tab to be present,
 * sends the request to exactly one of them (a second tab, or a second device,
 * must not also apply a change), and waits for that one's answer.
 */
async function relayCall(client, userId, name, args, timing) {
  const { requestEvent, responseEvent, topicPrefix } = manifest.protocol;
  const channel = client.channel(`${topicPrefix}${userId}`, {
    config: { private: true, broadcast: { self: false, ack: true } },
  });

  const id = randomUUID();
  let answered;
  const answer = new Promise((resolve) => {
    answered = resolve;
  });
  let presenceSeen;
  const present = new Promise((resolve) => {
    presenceSeen = resolve;
  });

  channel.on("broadcast", { event: responseEvent }, ({ payload }) => {
    if (payload && payload.id === id) answered(payload);
  });
  channel.on("presence", { event: "sync" }, () => {
    const responders = Object.keys(channel.presenceState());
    if (responders.length) presenceSeen(responders);
  });

  try {
    const subscribed = await within(
      timing.presence,
      new Promise((resolve) => {
        channel.subscribe((status) => {
          if (status === "SUBSCRIBED") resolve(true);
          else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") resolve(false);
        });
      }),
      false
    );
    if (!subscribed) {
      return text("Could not reach your Canopy Budget tab just now. Try again in a moment.", true);
    }

    const responders = await within(timing.presence, present, null);
    if (!responders) return text(NO_TAB, true);
    // Stable, so the same tab answers a run of calls.
    const to = [...responders].sort()[0];

    await channel.send({ type: "broadcast", event: requestEvent, payload: { id, to, name, arguments: args } });
    const reply = await within(timing.answer, answer, null);
    if (!reply) {
      return text("Your Canopy Budget tab didn't answer in time. Make sure it is open and unlocked, then try again.", true);
    }
    return text(String(reply.text ?? ""), reply.ok === false);
  } finally {
    await client.removeChannel(channel);
  }
}

/**
 * The `/api/mcp` handler. `createClient` is `@supabase/supabase-js`'s, or a
 * stand-in with the same shape.
 */
function createRelayHandler({ createClient, env = process.env, timing = {} } = {}) {
  const waits = { presence: timing.presence ?? PRESENCE_WAIT_MS, answer: timing.answer ?? ANSWER_WAIT_MS };

  return async function handler(req, res) {
    if (req.method !== "POST") {
      // Stateless: no stream to resume, no session to end.
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.end();
      return;
    }

    const { url, anonKey } = supabaseSettings(env);
    if (!url || !anonKey) {
      res.statusCode = 500;
      res.end("The connector is not configured: set SUPABASE_URL and SUPABASE_ANON_KEY.");
      return;
    }

    const token = bearer(req);
    if (!token) return unauthorized(req, res, env);

    const client = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data, error } = await client.auth.getUser(token);
    const userId = data && data.user && data.user.id;
    if (error || !userId) return unauthorized(req, res, env, "The sign-in has expired. Connect again.");
    await client.realtime.setAuth(token);

    const server = new Server(
      { name: "canopy-budget", title: "Canopy Budget", version: VERSION },
      { capabilities: { tools: {} }, instructions: manifest.instructions }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: manifest.tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      if (!manifest.tools.some((tool) => tool.name === name)) return text(`No tool named "${name}".`, true);
      return relayCall(client, userId, name, args || {}, waits);
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
      client.removeAllChannels();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}

/** The `/.well-known/oauth-protected-resource` handler. */
function createResourceMetadataHandler({ env = process.env } = {}) {
  return function handler(req, res) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(JSON.stringify(protectedResource(req, env)));
  };
}

module.exports = {
  createRelayHandler,
  createResourceMetadataHandler,
  protectedResource,
  NO_TAB,
};
