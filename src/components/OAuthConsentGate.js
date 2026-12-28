import { useCallback, useEffect, useState } from "react";
import { getSupabase } from "../supabaseClient";
import Button from "./Button";

/**
 * Where Claude's sign-in lands: the consent page for the Supabase project's
 * OAuth 2.1 server, at `/oauth/consent?authorization_id=…`.
 *
 * Mounted inside `AuthGate` and above everything else, so it asks only that
 * the person is signed in — not that the books are unlocked, which approving a
 * connection does not need. Any other path renders the app as usual.
 *
 * It says what is being approved in the household's terms rather than the
 * client's: which app is asking, that it can read the books (and change them
 * if changes are switched on), and that it only works while the app is open in
 * a browser where the connector is on. Approving or declining hands the
 * browser back to the client through the `redirect_url` Supabase returns.
 * Access can be taken back from Claude's connector settings.
 */
export const CONSENT_PATH = "/oauth/consent";

export default function OAuthConsentGate({ children, location = window.location }) {
  if (location.pathname !== CONSENT_PATH) return children;
  const authorizationId = new URLSearchParams(location.search).get("authorization_id");
  return <OAuthConsent authorizationId={authorizationId} location={location} />;
}

function OAuthConsent({ authorizationId, location }) {
  const navigate = useCallback((url) => location.assign(url), [location]);
  const [details, setDetails] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    async function load() {
      if (!authorizationId) {
        setError("This sign-in link is missing its request. Start connecting again from Claude.");
        return;
      }
      const { data, error: failed } = await getSupabase().auth.oauth.getAuthorizationDetails(authorizationId);
      if (!current) return;
      if (failed || !data) {
        setError(failed?.message || "This sign-in request has expired. Start connecting again from Claude.");
        return;
      }
      // Already approved once: Supabase hands back where to go.
      if (!("authorization_id" in data) && data.redirect_url) {
        navigate(data.redirect_url);
        return;
      }
      setDetails(data);
    }
    load();
    return () => {
      current = false;
    };
  }, [authorizationId, navigate]);

  async function decide(approve) {
    setBusy(true);
    const oauth = getSupabase().auth.oauth;
    const { data, error: failed } = approve
      ? await oauth.approveAuthorization(authorizationId)
      : await oauth.denyAuthorization(authorizationId);
    if (failed || !data?.redirect_url) {
      setBusy(false);
      setError(failed?.message || "That did not go through. Start connecting again from Claude.");
      return;
    }
    navigate(data.redirect_url);
  }

  const client = details?.client?.name || "An app";

  return (
    <div className="flex min-h-screen items-center justify-center bg-ledger px-4">
      <main className="w-full max-w-md rounded-2xl border border-edge bg-panel p-6">
        <h1 className="font-sans text-xl font-semibold tracking-tight text-chalk">
          {details ? `${client} wants to use your Canopy Budget books` : "Connect to Canopy Budget"}
        </h1>

        {error && (
          <p role="alert" className="mt-4 font-sans text-row leading-relaxed text-vermilion">
            {error}
          </p>
        )}

        {!error && !details && <p className="mt-4 font-sans text-row text-chalk-soft">Loading…</p>}

        {details && (
          <>
            <ul className="mt-4 list-disc space-y-2 pl-5 font-sans text-row leading-relaxed text-chalk-soft">
              <li>It can read your books: balances, envelopes, transactions, goals and reports.</li>
              <li>It can change them only if you turn on “Let Claude make changes” in Settings.</li>
              <li>
                It only works while Canopy Budget is open and unlocked in a browser where the Claude
                connector is on. Your books stay encrypted on the server.
              </li>
              <li>What it reads is sent to the app that is asking.</li>
            </ul>
            <p className="mt-4 font-sans text-label text-chalk-soft">
              It will return you to {details.redirect_uri}
            </p>
            <div className="mt-6 flex flex-wrap gap-2">
              <Button variant="primary" type="button" disabled={busy} onClick={() => decide(true)}>
                Allow
              </Button>
              <Button variant="outline" type="button" disabled={busy} onClick={() => decide(false)}>
                Don't allow
              </Button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
