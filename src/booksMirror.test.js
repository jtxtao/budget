import { createBooksMirror, handleKey, MIRROR_STATUS, mirrorSupported } from "./booksMirror";
import { parseBooks } from "./booksFile";
import { setStorageScope, writeKey } from "./storage";

/**
 * The copy for Claude, driven with a fake file handle and a hand-run clock:
 * jsdom has neither `showSaveFilePicker` nor IndexedDB, and what is under test
 * is the controller's rule — when it writes, what it writes, and which file —
 * not the browser's API.
 */

function fakeFile(name = "canopy-budget-for-claude.json", { permission = "granted" } = {}) {
  const file = {
    name,
    permission,
    writes: [],
    failWith: null,
    queryPermission: jest.fn(async () => file.permission),
    requestPermission: jest.fn(async () => {
      file.permission = file.granting ?? "granted";
      return file.permission;
    }),
    createWritable: jest.fn(async () => {
      if (file.failWith) {
        const err = new Error(file.failWith);
        err.name = file.failWith;
        throw err;
      }
      let text = "";
      return {
        write: async (chunk) => {
          text += chunk;
        },
        close: async () => {
          file.writes.push(text);
        },
      };
    }),
  };
  return file;
}

function fakeHandles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get: jest.fn(async (key) => map.get(key) ?? null),
    set: jest.fn(async (key, value) => void map.set(key, value)),
    delete: jest.fn(async (key) => void map.delete(key)),
  };
}

/** Timers held until the test says so, so "a burst is one write" is checkable. */
function manualClock() {
  let queue = [];
  return {
    schedule: (fn) => {
      const id = Symbol("timer");
      queue.push({ id, fn });
      return id;
    },
    cancel: (id) => {
      queue = queue.filter((t) => t.id !== id);
    },
    pending: () => queue.length,
    runAll: () => {
      const due = queue;
      queue = [];
      due.forEach((t) => t.fn());
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function make({ handles, pickFile, clock = manualClock() } = {}) {
  const mirror = createBooksMirror({
    supported: true,
    handles,
    pickFile,
    now: () => new Date("2026-12-13T15:00:00Z"),
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  return { mirror, clock };
}

const ACCOUNT = { id: "a1", name: "Checking", openingBalanceCents: 0 };

beforeEach(() => {
  localStorage.clear();
  setStorageScope(null);
});

afterEach(() => setStorageScope(null));

describe("whether this browser can keep a file", () => {
  it("needs the file picker and IndexedDB, and is off in jsdom", () => {
    expect(mirrorSupported(window)).toBe(false);
    expect(mirrorSupported({ showSaveFilePicker() {}, indexedDB: {} })).toBe(true);
    expect(mirrorSupported({ showSaveFilePicker() {} })).toBe(false);
    expect(mirrorSupported({ showSaveFilePicker() {}, indexedDB: {}, isSecureContext: false })).toBe(false);
  });

  it("does nothing at all where it is unsupported", async () => {
    const handles = fakeHandles();
    const mirror = createBooksMirror({ supported: false, handles });
    mirror.start();
    await flush();
    expect(mirror.getState().status).toBe(MIRROR_STATUS.UNSUPPORTED);
    expect(handles.get).not.toHaveBeenCalled();
  });
});

describe("choosing a file", () => {
  it("writes an export of the books straight away, one the app can restore", async () => {
    writeKey("accounts", [ACCOUNT]);
    const file = fakeFile();
    const handles = fakeHandles();
    const { mirror } = make({ handles, pickFile: async () => file });
    mirror.start();
    await flush();
    expect(mirror.getState().status).toBe(MIRROR_STATUS.OFF);

    expect(await mirror.choose()).toEqual({ ok: true });

    expect(handles.map.get(handleKey(null))).toBe(file);
    expect(file.writes).toHaveLength(1);
    const parsed = parseBooks(file.writes[0]);
    expect(parsed.ok).toBe(true);
    expect(parsed.snapshot.accounts).toEqual([ACCOUNT]);
    expect(JSON.parse(file.writes[0]).exportedAt).toBe("2026-12-13T15:00:00.000Z");
    // Stamped as the browser's copy, so the MCP server will not write into it.
    expect(JSON.parse(file.writes[0]).mirror).toBe(true);
    expect(mirror.getState()).toMatchObject({
      status: MIRROR_STATUS.ON,
      fileName: file.name,
      writtenAt: "2026-12-13T15:00:00.000Z",
    });
  });

  it("treats a dismissed picker as an answer, not a failure", async () => {
    const handles = fakeHandles();
    const abort = Object.assign(new Error("dismissed"), { name: "AbortError" });
    const { mirror } = make({ handles, pickFile: async () => Promise.reject(abort) });
    mirror.start();
    await flush();

    expect(await mirror.choose()).toEqual({ ok: false, canceled: true });
    expect(mirror.getState().status).toBe(MIRROR_STATUS.OFF);
    expect(handles.set).not.toHaveBeenCalled();
  });

  it("never writes the outbox or the cached key", async () => {
    writeKey("accounts", [ACCOUNT]);
    writeKey("pendingSync", { accounts: [ACCOUNT] });
    writeKey("booksKey", "not-a-real-key");
    const file = fakeFile();
    const { mirror } = make({ handles: fakeHandles(), pickFile: async () => file });
    mirror.start();
    await flush();
    await mirror.choose();

    const { data } = JSON.parse(file.writes[0]);
    expect(Object.keys(data)).not.toContain("pendingSync");
    expect(Object.keys(data)).not.toContain("booksKey");
  });
});

describe("keeping it up to date", () => {
  it("writes once for a burst of changes, and not at all for a write of nothing new", async () => {
    const file = fakeFile();
    const { mirror, clock } = make({ handles: fakeHandles(), pickFile: async () => file });
    mirror.start();
    await flush();
    await mirror.choose();
    expect(file.writes).toHaveLength(1);

    writeKey("accounts", [ACCOUNT]);
    writeKey("accounts", [{ ...ACCOUNT, name: "Joint checking" }]);
    expect(clock.pending()).toBe(1);
    clock.runAll();
    await mirror.settled();
    expect(file.writes).toHaveLength(2);
    expect(parseBooks(file.writes[1]).snapshot.accounts[0].name).toBe("Joint checking");

    // The same value again is not a write in storage, so nothing is scheduled.
    writeKey("accounts", [{ ...ACCOUNT, name: "Joint checking" }]);
    expect(clock.pending()).toBe(0);
  });

  it("ignores keys that are not the books", async () => {
    const file = fakeFile();
    const { mirror, clock } = make({ handles: fakeHandles(), pickFile: async () => file });
    mirror.start();
    await flush();
    await mirror.choose();

    writeKey("pendingSync", { anything: true });
    expect(clock.pending()).toBe(0);
  });

  it("writes again on the next visit even when nothing changed, so the file says it was checked", async () => {
    writeKey("accounts", [ACCOUNT]);
    const file = fakeFile();
    const handles = fakeHandles({ [handleKey(null)]: file });
    const { mirror } = make({ handles });
    mirror.start();
    await flush();
    await mirror.settled();

    expect(mirror.getState().status).toBe(MIRROR_STATUS.ON);
    expect(file.writes).toHaveLength(1);
  });
});

describe("permission", () => {
  it("pauses on a visit where the browser wants asking again, and catches up on Resume", async () => {
    const file = fakeFile(undefined, { permission: "prompt" });
    const handles = fakeHandles({ [handleKey(null)]: file });
    const { mirror, clock } = make({ handles });
    mirror.start();
    await flush();

    expect(mirror.getState()).toMatchObject({ status: MIRROR_STATUS.PAUSED, fileName: file.name });
    writeKey("accounts", [ACCOUNT]);
    expect(clock.pending()).toBe(0);
    expect(file.writes).toHaveLength(0);

    expect(await mirror.resume()).toEqual({ ok: true });
    expect(file.writes).toHaveLength(1);
    expect(parseBooks(file.writes[0]).snapshot.accounts).toEqual([ACCOUNT]);
  });

  it("stays paused, and says so, when Resume is refused", async () => {
    const file = fakeFile(undefined, { permission: "prompt" });
    file.granting = "denied";
    const { mirror } = make({ handles: fakeHandles({ [handleKey(null)]: file }) });
    mirror.start();
    await flush();

    const result = await mirror.resume();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/did not allow/);
    expect(mirror.getState().status).toBe(MIRROR_STATUS.PAUSED);
  });

  it("stops and asks for a new file when the old one is gone", async () => {
    const file = fakeFile();
    const { mirror, clock } = make({ handles: fakeHandles(), pickFile: async () => file });
    mirror.start();
    await flush();
    await mirror.choose();

    file.failWith = "NotFoundError";
    writeKey("accounts", [ACCOUNT]);
    clock.runAll();
    await mirror.settled();
    expect(mirror.getState().status).toBe(MIRROR_STATUS.ERROR);
    expect(mirror.getState().error).toMatch(/moved or deleted/);
  });
});

describe("whose books", () => {
  it("keeps a file per set of books, so another account's never lands in this one", async () => {
    const mine = fakeFile("mine.json");
    const handles = fakeHandles({ [handleKey("u1:h1")]: mine });
    const { mirror, clock } = make({ handles });

    setStorageScope("u1:h1");
    mirror.start();
    await flush();
    await mirror.settled();
    expect(mirror.getState().status).toBe(MIRROR_STATUS.ON);
    expect(mine.writes).toHaveLength(1);

    // Another account on this browser: no file of its own, so nothing written.
    setStorageScope("u2:h9");
    writeKey("accounts", [ACCOUNT]);
    await flush();
    expect(mirror.getState().status).toBe(MIRROR_STATUS.OFF);
    clock.runAll();
    await mirror.settled();
    expect(mine.writes).toHaveLength(1);
  });

  it("forgets the file on Stop and leaves it where it is", async () => {
    const file = fakeFile();
    const handles = fakeHandles();
    const { mirror, clock } = make({ handles, pickFile: async () => file });
    mirror.start();
    await flush();
    await mirror.choose();

    await mirror.stop();
    expect(handles.map.has(handleKey(null))).toBe(false);
    expect(mirror.getState().status).toBe(MIRROR_STATUS.OFF);

    writeKey("accounts", [ACCOUNT]);
    clock.runAll();
    await mirror.settled();
    expect(file.writes).toHaveLength(1);
  });
});
