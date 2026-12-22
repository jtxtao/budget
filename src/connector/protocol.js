/**
 * The wire between the web connector's relay (`api/mcp.js`) and the tab that
 * answers it (`responder.js`). Plain constants, shared by both ends — the relay
 * reads them out of the generated `api/_lib/connector.json` — so the two cannot
 * come to disagree about a name. `.claude/MCP.md` has the design.
 */

/** One private Realtime channel per person: `canopy-mcp:<auth.uid()>`. */
export const TOPIC_PREFIX = "canopy-mcp:";

export const topicFor = (userId) => `${TOPIC_PREFIX}${userId}`;

/** Relay → tab: `{ id, to, name, arguments }`. */
export const REQUEST_EVENT = "tool_request";

/** Tab → relay: `{ id, ok, text }` — `text` is the tool result, already JSON. */
export const RESPONSE_EVENT = "tool_response";

/**
 * The largest answer the tab will send back. Realtime caps a broadcast's size,
 * and an answer this long is a search that should have been narrower anyway.
 */
export const MAX_RESPONSE_CHARS = 200000;
