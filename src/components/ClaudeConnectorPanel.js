import { useState, useSyncExternalStore } from "react";
import { getConnectorSettings, setConnectorSettings, subscribeConnectorSettings } from "../connector/settings";
import { useAuth } from "../contexts/AuthContext";
import {
  connectorAvailable,
  CONNECTOR_STATUS,
  getConnectorStatus,
  subscribeConnectorStatus,
} from "../hooks/useClaudeConnector";
import { isDesktop } from "../storage";
import Button from "./Button";

/**
 * The Claude connector's switches, beside the copy for Claude.
 *
 * Closed by default and off until turned on, for the reasons `ClaudeCopyPanel`
 * gives: it is set up once, and what it says about privacy has to come before
 * the switch, not after. **Not shown in the desktop shell**, whose books reach
 * Claude through the local server instead.
 *
 * It says what makes this one different from every other part of the app: the
 * books stay sealed on the server, so Claude can only reach them through a
 * browser that has them open — this one, while it is open and switched on.
 */
export default function ClaudeConnectorPanel() {
  const settings = useSyncExternalStore(subscribeConnectorSettings, getConnectorSettings, getConnectorSettings);
  const status = useSyncExternalStore(subscribeConnectorStatus, getConnectorStatus, getConnectorStatus);
  const { user } = useAuth() ?? {};
  const [copied, setCopied] = useState(false);

  if (isDesktop()) return null;

  const url = `${window.location.origin}/api/mcp`;
  const available = connectorAvailable(user);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-edge bg-panel">
      <details>
        <summary className="cursor-pointer px-4 py-3 marker:text-chalk-soft">
          <span className="font-sans text-base font-semibold tracking-tight text-chalk">Claude connector</span>
          <span className="ml-3 text-label uppercase text-chalk-soft">{statusLabel(status, settings)}</span>
        </summary>

        <div className="border-t border-edge">
          <p className="px-4 py-3 font-sans text-row leading-relaxed text-chalk-soft">
            Lets Claude read your books, and change them if you allow it, from the web, your phone or
            Claude Desktop. Your books stay encrypted on the server, so Claude can only reach
            them through a browser that has them open: this one, while Canopy Budget is open here and
            this is on. The figures Claude reads are sent to Anthropic when Claude uses them.
          </p>

          {!available ? (
            <p className="border-t border-edge px-4 py-3 font-sans text-row leading-relaxed text-chalk-soft">
              Sign in to an account to use the connector. Books kept only in this browser are not
              reachable from anywhere else.
            </p>
          ) : (
            <>
              <div className="space-y-3 border-t border-edge px-4 py-3">
                <label className="flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 shrink-0 accent-azure"
                    checked={settings.enabled}
                    onChange={(event) => setConnectorSettings({ enabled: event.target.checked })}
                  />
                  <span className="font-sans text-row text-chalk">Answer Claude from this browser</span>
                </label>
                <label className={`flex items-center gap-2.5 ${settings.enabled ? "cursor-pointer" : "opacity-60"}`}>
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 shrink-0 accent-azure"
                    checked={settings.allowWrites}
                    disabled={!settings.enabled}
                    onChange={(event) => setConnectorSettings({ allowWrites: event.target.checked })}
                  />
                  <span className="font-sans text-row text-chalk">Let Claude make changes</span>
                </label>
                <p className="font-sans text-row leading-relaxed text-chalk-soft">
                  With changes on, Claude can add, correct and delete transactions, change categories
                  and accounts, and assign or move money, under the same rules as the forms here. Each
                  change is saved to your account like an edit you made.
                </p>
              </div>

              {status === CONNECTOR_STATUS.ERROR && (
                <p role="alert" className="border-t border-edge px-4 py-3 font-sans text-row leading-relaxed text-vermilion">
                  Could not reach the connector channel. Check that the server has been set up for it
                  (see the README), then reload.
                </p>
              )}

              <div className="border-t border-edge px-4 py-3">
                <p className="font-sans text-row leading-relaxed text-chalk-soft">
                  To connect, add a custom connector in Claude with this address, and sign in with
                  this account when Claude asks:
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 break-all font-mono text-row text-chalk">{url}</code>
                  <Button variant="outline" size="sm" type="button" onClick={copy}>
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </details>
    </section>
  );
}

function statusLabel(status, settings) {
  switch (status) {
    case CONNECTOR_STATUS.LISTENING:
      return settings.allowWrites ? "On, with changes" : "On, read-only";
    case CONNECTOR_STATUS.WAITING:
      return "On in another tab";
    case CONNECTOR_STATUS.CONNECTING:
      return "Connecting";
    case CONNECTOR_STATUS.ERROR:
      return "Not connected";
    case CONNECTOR_STATUS.UNAVAILABLE:
      return "";
    default:
      return "Off";
  }
}
