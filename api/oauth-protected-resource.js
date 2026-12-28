/**
 * `/.well-known/oauth-protected-resource` (and the `/api/mcp`-suffixed form),
 * rewritten here by `vercel.json`: tells Claude that `/api/mcp` is signed into
 * through the Supabase project's OAuth 2.1 server.
 */
const { createResourceMetadataHandler } = require("./_lib/relay");

module.exports = createResourceMetadataHandler();
