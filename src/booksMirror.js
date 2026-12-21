import { serializeBooks } from "./booksFile";
import { getStorageScope, isDesktop, snapshotScope, subscribeBookWrites } from "./storage";

/**
 * A copy of the books, kept up to date in a file the household chose, so that
 * Claude Desktop's extension can read the web version's books.
 *
 * **Why a file, and why the browser writes it.** The extension (`src/mcp/`,
 * `.claude/MCP.md`) reads a books file on disk and never Supabase, because the
 * server copy is sealed under a key only the browser holds. Signed in on the
 * web, that left one route: export, point the extension at the export, and
 * watch it go stale. This is the export, written again whenever the books
 * change, through the browser's File System Access API — so nothing new
 * reaches the server, the books password stays in the browser, and the
 * extension needs no change at all: it already re-reads its file when the
 * modification time moves.
 *
 * **What is written is exactly an export**: `serializeBooks(snapshotScope())`,
 * the same envelope "Export to a file" downloads, so the file can also be
 * restored from, and the allow-list that keeps the outbox and the cached key
 * out of an export keeps them out of this too. The one difference is a
 * `mirror: true` stamp, which import ignores and the MCP server's write tools
 * read: a change written into a file this tab rewrites would not last.
 *
 * Four things about the browser shape the states below:
 *
 *   - **Chrome and Edge only.** `showSaveFilePicker` is not in Safari or
 *     Firefox, so `unsupported` is a real state with its own wording, not an
 *     error. The desktop shell has its own file and is `unsupported` here too.
 *   - **A file handle survives a reload, its permission may not.** The handle
 *     is kept in IndexedDB (it is structured-cloneable and holds no books), and
 *     on the next visit `queryPermission` is asked. Chrome's "Allow on every
 *     visit" answers `granted`; otherwise it is `prompt`, and only a click may
 *     ask again — that is `paused`, and the panel's Resume button.
 *   - **One handle per scope**, keyed as storage is (`<uid>:<householdId>`,
 *     `guest`, or the local books), so signing into another account or
 *     switching household never writes one set of books over another's file.
 *   - **Write when opened, then when something changes.** The first write of a
 *     session is unconditional, so the file's modification time says "the app
 *     confirmed these were current then" — which is what the extension reports
 *     to Claude as how fresh the figures are. After that an unchanged snapshot
 *     is not written again.
 *
 * The file is plain JSON on the household's disk, like any export. That is the
 * trade this makes, stated where it is switched on.
 */

export const MIRROR_STATUS = {
  UNSUPPORTED: "unsupported",
  /** Not yet known: the handle is being read back. */
  LOADING: "loading",
  OFF: "off",
  /** A file is chosen but the browser wants permission asked again, by a click. */
  PAUSED: "paused",
  ON: "on",
  ERROR: "error",
};

export const MIRROR_FILENAME = "canopy-budget-for-claude.json";

/** Coalesces a burst of blur-commits into one write, as `SyncContext` does for the wire. */
const WRITE_DELAY_MS = 1500;

/** Whether this browser can keep a file at all. */
export function mirrorSupported(win = typeof window === "undefined" ? undefined : window) {
  return Boolean(
    win &&
      !isDesktop() &&
      win.isSecureContext !== false &&
      typeof win.showSaveFilePicker === "function" &&
      typeof win.indexedDB !== "undefined"
  );
}

/** Which handle a scope's books are written through. */
export function handleKey(scope) {
  return `books:${scope ?? "local"}`;
}

/**
 * The controller. Every outside thing is passed in, so the suite drives it
 * with a fake handle and a fake clock and jsdom never needs the real API.
 */
export function createBooksMirror({
  supported,
  handles,
  pickFile,
  currentScope = getStorageScope,
  snapshot = snapshotScope,
  subscribe = subscribeBookWrites,
  now = () => new Date(),
  delayMs = WRITE_DELAY_MS,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
}) {
  let state = supported ? { status: MIRROR_STATUS.LOADING } : { status: MIRROR_STATUS.UNSUPPORTED };
  const listeners = new Set();

  let started = false;
  let loadedScope; // undefined = nothing loaded yet; null is the local books
  let handle = null;
  let lastWritten = null; // the books as last written, without the timestamp
  let timer = null;
  let writing = null;
  let again = false;

  function set(patch) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  async function permission(h, ask) {
    const options = { mode: "readwrite" };
    try {
      const answer = await (ask ? h.requestPermission(options) : h.queryPermission(options));
      return answer === "granted";
    } catch {
      return false;
    }
  }

  async function load(scope) {
    loadedScope = scope;
    handle = null;
    lastWritten = null;
    set({ status: MIRROR_STATUS.LOADING, fileName: null, writtenAt: null, error: null });

    let stored = null;
    try {
      stored = await handles.get(handleKey(scope));
    } catch {
      stored = null;
    }
    // The scope moved while IndexedDB answered; the newer load owns the state.
    if (loadedScope !== scope) return;

    if (!stored) {
      set({ status: MIRROR_STATUS.OFF });
      return;
    }
    handle = stored;
    if (await permission(stored, false)) {
      if (loadedScope !== scope) return;
      set({ status: MIRROR_STATUS.ON, fileName: stored.name });
      await write({ force: true });
    } else if (loadedScope === scope) {
      set({ status: MIRROR_STATUS.PAUSED, fileName: stored.name });
    }
  }

  async function writeNow(force) {
    if (!handle || state.status !== MIRROR_STATUS.ON) return;
    const scope = loadedScope;
    const books = snapshot(scope);
    const body = JSON.stringify(books);
    if (!force && body === lastWritten) return;

    const at = now();
    try {
      const writable = await handle.createWritable();
      await writable.write(serializeBooks(books, { at, mirror: true }));
      await writable.close();
    } catch (err) {
      if (loadedScope !== scope) return;
      if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
        set({ status: MIRROR_STATUS.PAUSED });
      } else if (err?.name === "NotFoundError") {
        set({
          status: MIRROR_STATUS.ERROR,
          error: "The file was moved or deleted, so it is no longer being kept up to date. Choose where to keep it again.",
        });
      } else {
        // Kept on: a full disk or a busy file is worth trying again next change.
        set({ error: `Could not write the file: ${err?.message || "the browser refused"}.` });
      }
      return;
    }
    if (loadedScope !== scope) return;
    lastWritten = body;
    set({ writtenAt: at.toISOString(), error: null });
  }

  /** One write at a time; a change that lands during one gets one more after it. */
  function write({ force = false } = {}) {
    if (writing) {
      again = true;
      return writing;
    }
    writing = (async () => {
      try {
        await writeNow(force);
        while (again) {
          again = false;
          await writeNow(false);
        }
      } finally {
        writing = null;
      }
    })();
    return writing;
  }

  function onBookWrite() {
    const scope = currentScope();
    if (scope !== loadedScope) {
      // Signed in, signed out, or switched household: a different set of books,
      // so a different file or none.
      if (timer) cancel(timer);
      timer = null;
      load(scope);
      return;
    }
    if (state.status !== MIRROR_STATUS.ON) return;
    if (timer) cancel(timer);
    timer = schedule(() => {
      timer = null;
      write();
    }, delayMs);
  }

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Idempotent: the first caller starts it, every later one is a no-op. */
    start() {
      if (!supported || started) return;
      started = true;
      subscribe(onBookWrite);
      load(currentScope());
    },

    /** From a click: pick the file, remember it, write it. */
    async choose() {
      if (!supported) return { ok: false, error: "This browser cannot keep a file up to date." };
      let picked;
      try {
        picked = await pickFile();
      } catch (err) {
        // Dismissing the picker is an answer, not a failure — `offerFile`'s rule.
        if (err?.name === "AbortError") return { ok: false, canceled: true };
        return { ok: false, error: "The browser would not open a file for writing." };
      }
      const scope = currentScope();
      try {
        await handles.set(handleKey(scope), picked);
      } catch {
        return { ok: false, error: "The browser would not remember the file, so it cannot be kept up to date." };
      }
      loadedScope = scope;
      handle = picked;
      lastWritten = null;
      set({ status: MIRROR_STATUS.ON, fileName: picked.name, writtenAt: null, error: null });
      await write({ force: true });
      return { ok: true };
    },

    /** From a click: ask for permission again, then catch the file up. */
    async resume() {
      if (!handle) return { ok: false, error: "No file has been chosen." };
      if (!(await permission(handle, true))) {
        return { ok: false, error: "The browser did not allow writing to the file." };
      }
      set({ status: MIRROR_STATUS.ON, error: null });
      await write({ force: true });
      return { ok: true };
    },

    /** Stop writing and forget the file. The file itself is left where it is. */
    async stop() {
      if (timer) cancel(timer);
      timer = null;
      const scope = loadedScope === undefined ? currentScope() : loadedScope;
      handle = null;
      lastWritten = null;
      try {
        await handles.delete(handleKey(scope));
      } catch {
        /* forgotten in memory either way; the next visit may find it again */
      }
      set({ status: MIRROR_STATUS.OFF, fileName: null, writtenAt: null, error: null });
      return { ok: true };
    },

    /** For the suite: wait for the write in flight, if any. */
    settled: () => writing ?? Promise.resolve(),
  };
}

/** IndexedDB as a three-verb map of file handles. No books are ever stored here. */
export function indexedDbHandles(idb = window.indexedDB) {
  const DB = "canopy-budget";
  const STORE = "fileHandles";

  function open() {
    return new Promise((resolve, reject) => {
      const request = idb.open(DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function run(mode, action) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  return {
    get: (key) => run("readonly", (store) => store.get(key)),
    set: (key, value) => run("readwrite", (store) => store.put(value, key)),
    delete: (key) => run("readwrite", (store) => store.delete(key)),
  };
}

let instance = null;

/** The one mirror this tab has, made on first use. */
export function getBooksMirror() {
  if (!instance) {
    const supported = mirrorSupported();
    instance = createBooksMirror({
      supported,
      handles: supported ? indexedDbHandles() : null,
      pickFile: () =>
        window.showSaveFilePicker({
          suggestedName: MIRROR_FILENAME,
          types: [{ description: "Canopy Budget books", accept: { "application/json": [".json"] } }],
        }),
    });
  }
  return instance;
}
