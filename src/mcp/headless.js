/* global globalThis */
// `globalThis` rather than `window`: in the server's own Node process there is
// no window until this module installs one, and it takes it away again after.
import React from "react";
import { renderToString } from "react-dom/server";
import AppProviders from "../contexts/AppProviders";
import { getStorageScope, resetStorageBackend, setStorageScope } from "../storage";

/**
 * The app's own maths, run outside the app.
 *
 * Every figure the MCP server reports comes from the same hooks the pages read,
 * inside the same seventeen providers, over the same migrations — never from a
 * second implementation, which would be a second definition of the envelope
 * identity and would one day disagree with the first.
 *
 * It works because of the seam `src/storage.js` already has for the desktop
 * shell: `desktopBackend` is seeded *entirely* from `bridge.takeSnapshot()` and
 * reads from memory afterwards. Installing a bridge whose snapshot is one set of
 * books, and whose two write verbs do nothing, gives every store exactly those
 * books with no way to write anywhere. `renderToString` then runs one render —
 * lazy initialisers and `useMemo`, which is where every store reads and every
 * hook computes — and **no effects**, which is where every store persists. The
 * server is read-only twice over: nothing it runs writes, and nothing it could
 * write to is real.
 *
 * Synchronous from start to finish, so two calls can never interleave over the
 * module-level backend.
 */
export function runProbe(documents, probe) {
  const hadWindow = typeof globalThis.window !== "undefined";
  if (!hadWindow) globalThis.window = {};
  const previousBridge = globalThis.window.__hbDesktop;
  const previousScope = getStorageScope();

  globalThis.window.__hbDesktop = readOnlyBridge(documents);
  setStorageScope(null); // the shell's local mode: bare keys are the books
  resetStorageBackend();

  let captured;
  let ran = false;
  function Probe() {
    captured = probe();
    ran = true;
    return null;
  }

  try {
    renderToString(
      <AppProviders>
        <Probe />
      </AppProviders>
    );
  } finally {
    if (previousBridge === undefined) delete globalThis.window.__hbDesktop;
    else globalThis.window.__hbDesktop = previousBridge;
    if (!hadWindow) delete globalThis.window;
    setStorageScope(previousScope);
    resetStorageBackend();
  }

  if (!ran) throw new Error("The books did not render.");
  return captured;
}

function readOnlyBridge(documents) {
  return {
    // A deep copy per call, so no store can ever hold a reference into the
    // documents the next call will read.
    takeSnapshot: () => JSON.parse(JSON.stringify(documents)),
    write() {},
    remove() {},
  };
}
