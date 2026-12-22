/**
 * The Claude connector's two switches, on this device: whether this browser
 * answers Claude at all, and whether it lets Claude make changes. Both off
 * until somebody turns them on.
 *
 * Device-local on purpose, like the copy for Claude: answering needs this
 * browser open and unlocked, so it is this browser that is being switched on,
 * not the household's books — another device the household uses says nothing
 * until it is switched on there too. Not a book key, so it never syncs and no
 * export carries it.
 */
const KEY = "claudeConnector";
const OFF = Object.freeze({ enabled: false, allowWrites: false });

const listeners = new Set();
let cached = null;

function read() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    return {
      enabled: stored?.enabled === true,
      allowWrites: stored?.allowWrites === true,
    };
  } catch {
    return OFF;
  }
}

export function getConnectorSettings() {
  if (!cached) cached = read();
  return cached;
}

export function setConnectorSettings(patch) {
  const next = { ...getConnectorSettings(), ...patch };
  // Changes mean nothing with the connector off, and switching it off again
  // should not leave them armed for the next time it is switched on.
  if (!next.enabled) next.allowWrites = false;
  cached = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* kept for this visit only */
  }
  for (const listener of listeners) listener();
}

export function subscribeConnectorSettings(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** For the tests, which reset storage between cases. */
export function resetConnectorSettings() {
  cached = null;
}
