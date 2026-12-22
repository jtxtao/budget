/**
 * The Canopy Budget connector for Claude, as a remote MCP server: `/api/mcp`.
 * A relay to the household's open tab, holding no books — `_lib/relay.js` and
 * `.claude/MCP.md` have the design.
 */
const { createClient } = require("@supabase/supabase-js");
const { createRelayHandler } = require("./_lib/relay");

module.exports = createRelayHandler({ createClient });
