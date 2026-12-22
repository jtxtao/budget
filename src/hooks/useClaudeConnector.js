import { useEffect, useRef, useSyncExternalStore } from "react";
import { applyBookChanges } from "../connector/applyChanges";
import { getConnectorSettings, subscribeConnectorSettings } from "../connector/settings";
import { useAuth } from "../contexts/AuthContext";
import { ROLES, useHousehold } from "../contexts/HouseholdContext";
import { getStorageScope, isDesktop, snapshotScope } from "../storage";
import { getSupabase, isSupabaseConfigured } from "../supabaseClient";
import { todayISO } from "../utils";

/**
 * Keep this tab answering the Claude connector while it is switched on.
 *
 * Mounted once, in `AppShell`, the way `useBooksMirror` is: on every page, for
 * as long as the app is open. It does nothing in the desktop shell (whose books
 * reach Claude through the local server), signed out, or with the switch off.
 *
 * **One tab per browser answers**, through the Web Locks API: the others wait
 * for the lock and take over if the answering tab closes. Across devices the
 * relay picks one present tab per call, so a change is never applied twice.
 *
 * The responder and everything it runs — the tools, the headless renderer
 * behind every change — are loaded only once the switch is on, so the app's
 * own bundle carries none of it.
 */

const LOCK = "canopy-budget-claude-connector";

export const CONNECTOR_STATUS = Object.freeze({
  OFF: "off",
  UNAVAILABLE: "unavailable",
  WAITING: "waiting",
  CONNECTING: "connecting",
  LISTENING: "listening",
  ERROR: "error",
});

let status = CONNECTOR_STATUS.OFF;
const listeners = new Set();
function setStatus(next) {
  if (status === next) return;
  status = next;
  for (const listener of listeners) listener();
}
export function getConnectorStatus() {
  return status;
}
export function subscribeConnectorStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether this build and this session can answer at all. */
export function connectorAvailable(user) {
  return !isDesktop() && isSupabaseConfigured && Boolean(user?.id);
}

export default function useClaudeConnector() {
  const settings = useSyncExternalStore(subscribeConnectorSettings, getConnectorSettings, getConnectorSettings);
  const { user } = useAuth() ?? {};
  const household = useHousehold();
  const userId = user?.id ?? null;
  const available = connectorAvailable(user);

  // Read by every request, so a switch or a role that moves takes effect on the
  // next call without reconnecting.
  const live = useRef(null);
  live.current = {
    allowWrites: settings.allowWrites,
    canWrite: household?.role !== ROLES.VIEWER,
    books: household?.activeHousehold?.name ?? null,
  };
  const responder = useRef(null);

  useEffect(() => {
    if (!available) {
      setStatus(CONNECTOR_STATUS.UNAVAILABLE);
      return undefined;
    }
    if (!settings.enabled) {
      setStatus(CONNECTOR_STATUS.OFF);
      return undefined;
    }

    let cancelled = false;
    let release = null;

    async function start() {
      const { createResponder } = await import("../connector/responder");
      if (cancelled) return;
      responder.current = createResponder({
        supabase: getSupabase(),
        userId,
        deviceId: randomId(),
        getContext: () => ({
          documents: snapshotScope(getStorageScope()),
          today: todayISO(),
          ...live.current,
        }),
        apply: (write, expected) => applyBookChanges(write, expected),
        onState: (state) => setStatus(state),
      });
    }

    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      setStatus(CONNECTOR_STATUS.WAITING);
      navigator.locks.request(
        LOCK,
        () =>
          new Promise((resolve) => {
            release = resolve;
            if (cancelled) resolve();
            else start();
          })
      );
    } else {
      start();
    }

    return () => {
      cancelled = true;
      responder.current?.stop();
      responder.current = null;
      release?.();
    };
  }, [available, settings.enabled, userId]);

  useEffect(() => {
    responder.current?.retrack();
  }, [settings.allowWrites]);
}

function randomId() {
  return window.crypto?.randomUUID?.() ?? `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
