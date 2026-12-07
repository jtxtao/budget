/**
 * `src/supabaseClient.js`, as the MCP bundle sees it: never configured.
 *
 * The build swaps this in for the real module (see `build.js`), so the account
 * server's client library is not in the bundle at all — not merely unused. The
 * providers already treat an unconfigured build as a supported mode (it is how
 * the whole test suite runs), so nothing above this notices the difference.
 * `smoke.js` checks the built bundle for the library's traces.
 */
export const isSupabaseConfigured = false;

export function getSupabase() {
  return null;
}
