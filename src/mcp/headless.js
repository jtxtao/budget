/* global globalThis */
// `globalThis` rather than `window`: in the server's own Node process there is
// no window until this module installs one, and it takes it away again after.
import React from "react";
import { renderToString } from "react-dom/server";
import { create, unstable_batchedUpdates as batched } from "react-test-renderer";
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

/**
 * A change to the books, made by the app's own mutators, run outside the app.
 *
 * The write half of `runProbe`, and the same promise one step further: **every
 * rule a change has to pass is the rule the app's own form passes.** Nothing
 * here validates a transaction, a category or an assignment, and nothing here
 * knows a cascade — deleting a category moves its spend and its funding because
 * `BudgetsContext` does that, not because the server remembered to. A second
 * set of rules would be a second definition of what the ledger allows, and it
 * would one day let in what the app refuses.
 *
 * `runProbe` cannot do this: `renderToString` runs no effects, and effects are
 * where every store persists. So this mounts the same providers with
 * `react-test-renderer`, which commits state and runs effects in plain Node
 * with no DOM. Its root is a legacy one, which matters twice: a `setState`
 * outside a batch commits synchronously, and a fresh render flushes whatever
 * effects the last one left pending. Both together make the whole thing
 * synchronous from start to finish without `act`, which React leaves out of
 * its production build — and the server is a production build.
 *
 * The bridge records rather than discards. `useSyncedState` writes every store
 * on mount (migrations and defaults, the same writes the desktop app makes the
 * moment it opens the file), so the books are read twice: once settled after
 * mount, and once after the steps. **Only what the steps moved is reported as a
 * change**, so a change to one transaction can never be what rewrites the
 * shape of every other document in the file.
 *
 * `useStores` is a hook run inside the providers on every render; each step is
 * `(stores, results) => result` and is handed what it returned *now*, so a
 * step that follows another (add a payee, then a transaction naming it) never
 * acts on a closure from before the first. A step's `{ ok: false, error }`
 * stops the run with nothing changed; a step returning nothing is a mutator that
 * reports nothing, and counts as done. Each step runs in one batch, the way an
 * event handler does, so a cascade commits once.
 *
 * Returns `{ ok, error, results, settled, documents, changed, stores }`:
 * `settled` is the books as read after mount and before any step, `documents`
 * the whole set after the steps, `changed` the keys they moved, and `stores`
 * what `useStores` read last.
 */
export function runMutation(documents, useStores, steps) {
  const hadWindow = typeof globalThis.window !== "undefined";
  if (!hadWindow) globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const previousBridge = globalThis.window.__hbDesktop;
  const previousScope = getStorageScope();
  // Outside Jest this is meaningless; inside it, it keeps React from asking
  // for an `act` this path deliberately does without.
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const bridge = recordingBridge(documents);
  globalThis.window.__hbDesktop = bridge;
  setStorageScope(null);
  resetStorageBackend();

  // Read by each step, written by every render: an object rather than a `let`
  // so the steps' closures hold one stable reference.
  const latest = { stores: undefined };
  function Probe() {
    latest.stores = useStores();
    return null;
  }
  const tree = (
    <AppProviders>
      <Probe />
    </AppProviders>
  );

  let renderer = null;
  try {
    renderer = create(tree);
    // The mount's own writes, flushed by the render this forces.
    renderer.update(tree);
    const settled = bridge.current();

    const results = [];
    for (const step of steps) {
      let result;
      batched(() => {
        result = step(latest.stores, results);
      });
      if (result && result.ok === false) {
        return { ok: false, error: result.error ?? "The change was refused.", results };
      }
      results.push(result ?? { ok: true });
      // Commit whatever the step left pending before the next one reads.
      renderer.update(tree);
    }

    renderer.unmount();
    renderer = null;
    const after = bridge.current();
    const changed = Object.keys(after).filter(
      (key) => JSON.stringify(after[key]) !== JSON.stringify(settled[key])
    );
    return { ok: true, results, settled, documents: after, changed, stores: latest.stores };
  } finally {
    if (renderer) renderer.unmount();
    if (previousBridge === undefined) delete globalThis.window.__hbDesktop;
    else globalThis.window.__hbDesktop = previousBridge;
    if (!hadWindow) delete globalThis.window;
    if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    setStorageScope(previousScope);
    resetStorageBackend();
  }
}

function recordingBridge(documents) {
  const state = new Map(Object.entries(JSON.parse(JSON.stringify(documents))));
  return {
    takeSnapshot: () => Object.fromEntries(state),
    write(key, json) {
      state.set(key, JSON.parse(json));
    },
    remove(key) {
      state.delete(key);
    },
    current: () => JSON.parse(JSON.stringify(Object.fromEntries(state))),
  };
}
