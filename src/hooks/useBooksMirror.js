import { useEffect, useSyncExternalStore } from "react";
import { getBooksMirror } from "../booksMirror";

/**
 * The copy for Claude (`src/booksMirror.js`): its state, and the controller.
 *
 * Mounted from `AppShell` so the copy is kept on every page, not only while
 * Settings is open, and read again by `ClaudeCopyPanel` for its wording. Not a
 * provider: it holds no books and nothing in the maths may read it, the reason
 * `useTheme` is a hook. Starting it is idempotent, so two callers are one
 * mirror.
 */
export default function useBooksMirror(mirror = getBooksMirror()) {
  const state = useSyncExternalStore(mirror.subscribe, mirror.getState, mirror.getState);
  useEffect(() => {
    mirror.start();
  }, [mirror]);
  return { ...state, mirror };
}
