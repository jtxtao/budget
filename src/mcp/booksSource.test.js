import path from "path";
import {
  chooseScope,
  createBooksReader,
  LOCAL_SCOPE_ID,
  locateBooks,
  readScopes,
} from "./booksSource";

/**
 * Finding the books on disk and narrowing them to what is safe to hand a model.
 *
 * The narrowing is the part with consequences: the shell's file holds the
 * device's cached master key and a hosted assistant's API key beside the books,
 * and only the allow-list stands between those and a tool result.
 */

const envelope = (data, extra = {}) => JSON.stringify({ app: "canopy-budget", schema: 1, data, ...extra });

const TX = [{ id: "t1", kind: "outflow", amountCents: 100, date: "2026-01-02" }];

describe("readScopes", () => {
  test("reads the envelope the shell writes, and a bare map", () => {
    for (const text of [envelope({ transactions: TX }), JSON.stringify({ transactions: TX })]) {
      const result = readScopes(text);
      expect(result.ok).toBe(true);
      expect(result.scopes).toEqual([
        expect.objectContaining({ id: LOCAL_SCOPE_ID, documents: { transactions: TX } }),
      ]);
    }
  });

  test("refuses a file from a newer version rather than half-reading it", () => {
    expect(readScopes(envelope({ transactions: TX }, { schema: 2 }))).toEqual({
      ok: false,
      error: expect.stringMatching(/newer version/),
    });
  });

  test("refuses what is not a set of books", () => {
    expect(readScopes("not json").ok).toBe(false);
    expect(readScopes("[1,2]").ok).toBe(false);
    expect(readScopes(JSON.stringify({ app: "canopy-budget", schema: 1, data: [] })).ok).toBe(false);
  });

  test("splits account caches from the local books, one scope each", () => {
    const result = readScopes(
      envelope({
        transactions: TX,
        "hb:user-aaaaaaaa:house-bbbbbbbb:transactions": TX,
        "hb:user-aaaaaaaa:house-bbbbbbbb:accounts": [{ id: "a1" }],
        "hb:user-cccccccc:transactions": TX,
      })
    );
    expect(result.scopes.map((scope) => scope.id)).toEqual([
      LOCAL_SCOPE_ID,
      "user-aaaaaaaa:house-bbbbbbbb",
      "user-cccccccc",
    ]);
    expect(result.scopes[1].documents).toEqual({ transactions: TX, accounts: [{ id: "a1" }] });
  });

  test("never exposes a key that is not one of the books", () => {
    const secrets = {
      booksKey: "raw-master-key",
      identityKey: "private-key",
      pendingSync: { transactions: TX },
      assistConfig: { anthropic: { apiKey: "sk-ant-secret" } },
      assistModel: "qwen2.5:7b",
      theme: "dark",
      activeHousehold: "house",
      importDecision: "declined",
      "hb:user-aaaaaaaa:booksKey": "another-key",
      "hb:user-aaaaaaaa:pendingSync": { transactions: TX },
      somethingFromNextYear: { secret: true },
    };
    const result = readScopes(envelope({ transactions: TX, ...secrets }));
    const exposed = JSON.stringify(result.scopes);
    for (const value of ["raw-master-key", "private-key", "sk-ant-secret", "another-key", "secret"]) {
      expect(exposed).not.toContain(value);
    }
    // The account that holds nothing but device bookkeeping is not a set of books.
    expect(result.scopes.map((scope) => scope.id)).toEqual([LOCAL_SCOPE_ID]);
  });

  test("a scope whose documents are all empty is not offered", () => {
    const result = readScopes(envelope({ transactions: [], accounts: [], budgets: [] }));
    expect(result).toEqual({ ok: true, scopes: [] });
  });
});

describe("chooseScope", () => {
  const scopes = [
    { id: LOCAL_SCOPE_ID, label: "local", documents: {} },
    { id: "user:house", label: "account", documents: {} },
  ];

  test("takes the only one there is", () => {
    expect(chooseScope(scopes.slice(0, 1))).toEqual({ ok: true, scope: scopes[0] });
  });

  test("refuses to guess between several, naming them", () => {
    const result = chooseScope(scopes);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/local/);
    expect(result.error).toMatch(/user:house/);
  });

  test("takes the one asked for, and says so when it does not exist", () => {
    expect(chooseScope(scopes, "user:house").scope).toBe(scopes[1]);
    expect(chooseScope(scopes, "nope")).toEqual({
      ok: false,
      error: expect.stringMatching(/No books named "nope"/),
    });
  });

  test("says when there are no books at all", () => {
    expect(chooseScope([]).ok).toBe(false);
  });
});

/** An in-memory disk with just the three calls the source makes. */
function fakeFs(files) {
  return {
    files,
    existsSync: (file) => file in files,
    statSync: (file) => {
      if (!(file in files)) throw new Error("ENOENT");
      return { mtimeMs: files[file].mtimeMs };
    },
    readFileSync: jest.fn((file) => {
      if (!(file in files)) throw new Error("ENOENT");
      return files[file].text;
    }),
  };
}

describe("locateBooks", () => {
  const base = { path: path.posix, env: {}, platform: "linux", homedir: "/home/h" };

  test("an explicit path wins over everything", () => {
    const fs = fakeFs({});
    expect(locateBooks({ ...base, fs, explicitPath: "/tmp/export.json" })).toMatchObject({
      ok: true,
      file: "/tmp/export.json",
    });
    expect(locateBooks({ ...base, fs, env: { CANOPY_BOOKS: "/tmp/env.json" } }).file).toBe(
      "/tmp/env.json"
    );
  });

  test("finds the shell's own file where Electron puts userData, per platform", () => {
    const cases = [
      ["linux", {}, "/home/h/.config/Canopy Budget/books.json"],
      ["linux", { XDG_CONFIG_HOME: "/xdg" }, "/xdg/Canopy Budget/books.json"],
      ["darwin", {}, "/home/h/Library/Application Support/Canopy Budget/books.json"],
      ["win32", { APPDATA: "/appdata" }, "/appdata/Canopy Budget/books.json"],
    ];
    for (const [platform, env, file] of cases) {
      const fs = fakeFs({ [file]: { text: "{}", mtimeMs: 1 } });
      expect(locateBooks({ ...base, fs, platform, env })).toMatchObject({ ok: true, file });
    }
  });

  test("falls back to the folder the app used before it was renamed", () => {
    const legacy = "/home/h/.config/Household Books/books.json";
    const fs = fakeFs({ [legacy]: { text: "{}", mtimeMs: 1 } });
    expect(locateBooks({ ...base, fs })).toMatchObject({ ok: true, file: legacy });
  });

  test("says where it looked when there is nothing", () => {
    expect(locateBooks({ ...base, fs: fakeFs({}) })).toEqual({
      ok: false,
      error: expect.stringContaining("/home/h/.config/Canopy Budget/books.json"),
    });
  });
});

describe("createBooksReader", () => {
  test("re-reads only when the file has changed", () => {
    const file = "/books.json";
    const fs = fakeFs({ [file]: { text: envelope({ transactions: TX }), mtimeMs: 1 } });
    const read = createBooksReader({ fs, locate: () => ({ ok: true, file, how: "configured" }) });

    const first = read();
    expect(first.ok).toBe(true);
    expect(first.scopes[0].documents.transactions).toHaveLength(1);
    read();
    expect(fs.readFileSync).toHaveBeenCalledTimes(1);

    fs.files[file] = { text: envelope({ transactions: [...TX, { ...TX[0], id: "t2" }] }), mtimeMs: 2 };
    expect(read().scopes[0].documents.transactions).toHaveLength(2);
    expect(fs.readFileSync).toHaveBeenCalledTimes(2);
  });

  test("reports a file that vanished rather than serving the old copy", () => {
    const file = "/books.json";
    const fs = fakeFs({ [file]: { text: envelope({ transactions: TX }), mtimeMs: 1 } });
    const read = createBooksReader({ fs, locate: () => ({ ok: true, file, how: "configured" }) });
    read();
    delete fs.files[file];
    expect(read().ok).toBe(false);
  });
});
