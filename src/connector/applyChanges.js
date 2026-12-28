import { readKey, scopedKey, STORE_KEYS, writeKey } from "../storage";

/**
 * Land a change the connector worked out into this tab's live books.
 *
 * The change was computed by the app's own mutators over a copy
 * (`callWriteTool`), so what is handed here is finished documents, keyed by
 * store. They reach the stores through the path another tab's edit already
 * takes: written to the cache, then announced with a `storage` event, which
 * `useSyncedState` applies to the store — and the store's own effect then
 * pushes it to the account, sealed, exactly as an edit typed here would be.
 * Nothing new knows how to sync.
 *
 * `expected` is each document as the change was worked out from; if any has
 * moved since (another device's edit arrived in between), nothing is applied.
 * Only `STORE_KEYS` are ever written.
 */
export function applyBookChanges(write, expected, win = window) {
  for (const key of Object.keys(write)) {
    if (!STORE_KEYS.includes(key)) return { ok: false, error: `"${key}" is not part of the books.` };
    if (JSON.stringify(readKey(key)) !== JSON.stringify(expected[key])) {
      return { ok: false, error: "The books changed while this was being worked out. Ask again." };
    }
  }
  for (const [key, value] of Object.entries(write)) {
    const serialized = JSON.stringify(value);
    writeKey(key, value);
    win.dispatchEvent(
      new win.StorageEvent("storage", { key: scopedKey(key), newValue: serialized, storageArea: win.localStorage })
    );
  }
  return { ok: true };
}
