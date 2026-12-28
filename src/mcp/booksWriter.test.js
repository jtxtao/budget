import fs from "fs";
import os from "os";
import path from "path";
import { BACKUP_DIR, createBooksWriter, KEEP_BACKUPS, openBy, whyNotWritable } from "./booksWriter";

/**
 * The one place the MCP server writes the books file.
 *
 * Real files in a real temporary folder, as `electronBooks.test.js` does and
 * for its reason: what is relied on is the filesystem's own rename, and a
 * mocked `fs` would only show that the writer calls it.
 *
 * What is pinned is everything that keeps a change from losing one: the
 * refusals (the app open, the browser's copy, a file that moved underneath),
 * the backup before every write, and that only the keys handed over change.
 */

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "canopy-writer-"));
  file = path.join(dir, "books.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const SECRETS = {
  booksKey: { raw: "synthetic-key" },
  assistConfig: { anthropic: { apiKey: "sk-ant-synthetic" } },
  "hb:user:house:transactions": [{ id: "theirs" }],
  "hb:user:house:booksKey": { raw: "synthetic-account-key" },
};

function seed(contents = { app: "canopy-budget", schema: 1, writtenAt: "2026-01-01T00:00:00.000Z", data: { budgets: [{ id: "b1" }], transactions: [], ...SECRETS } }) {
  fs.writeFileSync(file, JSON.stringify(contents));
  return fs.statSync(file);
}

const readFile = () => JSON.parse(fs.readFileSync(file, "utf8"));
const lock = (pid) => fs.writeFileSync(path.join(dir, "books.lock"), JSON.stringify({ pid }));

let clock = 0;
const writer = (isAlive = () => true) =>
  createBooksWriter({
    fs,
    path,
    isAlive,
    // A second apart, so every backup has its own name.
    now: () => new Date(Date.UTC(2026, 11, 21, 12, 0, clock++)),
  });

describe("writing", () => {
  test("changes only the keys it is handed, keeping every other key and the envelope", () => {
    const stat = seed();
    const result = writer()({
      file,
      readMtimeMs: stat.mtimeMs,
      readSize: stat.size,
      changes: { transactions: [{ id: "t1", amountCents: 1234 }] },
    });

    expect(result.ok).toBe(true);
    const written = readFile();
    expect(written.app).toBe("canopy-budget");
    expect(written.schema).toBe(1);
    expect(written.writtenAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(written.data).toEqual({
      budgets: [{ id: "b1" }],
      transactions: [{ id: "t1", amountCents: 1234 }],
      ...SECRETS,
    });
  });

  test("a bare map stays a bare map", () => {
    seed({ budgets: [{ id: "b1" }] });
    expect(writer()({ file, changes: { budgets: [] } }).ok).toBe(true);
    expect(readFile()).toEqual({ budgets: [] });
  });

  test("is owner-only, like the shell's own writes", () => {
    if (process.platform === "win32") return;
    seed();
    writer()({ file, changes: { budgets: [] } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("the backup", () => {
  test("is the file as it stood, taken before each write, without any account's keys", () => {
    seed();
    const result = writer()({ file, changes: { budgets: [] } });

    expect(path.dirname(result.backup)).toBe(path.join(dir, BACKUP_DIR));
    const backup = JSON.parse(fs.readFileSync(result.backup, "utf8"));
    expect(backup.data.budgets).toEqual([{ id: "b1" }]);
    expect(Object.keys(backup.data).some((key) => key.startsWith("hb:user:"))).toBe(false);
    expect(backup.data.booksKey).toBeUndefined();
  });

  test(`keeps the newest ${KEEP_BACKUPS}`, () => {
    seed();
    const write = writer();
    const backups = [];
    for (let n = 0; n < KEEP_BACKUPS + 3; n += 1) {
      backups.push(write({ file, changes: { budgets: [{ id: `b${n}` }] } }).backup);
    }
    const kept = fs.readdirSync(path.join(dir, BACKUP_DIR));
    expect(kept).toHaveLength(KEEP_BACKUPS);
    expect(fs.existsSync(backups[0])).toBe(false);
    expect(fs.existsSync(backups[backups.length - 1])).toBe(true);
  });
});

describe("refusals, each leaving the file exactly as it was", () => {
  function expectUntouched(result, message) {
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(message);
    expect(fs.existsSync(path.join(dir, BACKUP_DIR))).toBe(false);
  }

  test("the desktop app has the books open", () => {
    seed();
    lock(12345);
    const before = fs.readFileSync(file, "utf8");
    expectUntouched(writer(() => true)({ file, changes: { budgets: [] } }), /Close the app/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  test("but not a lock left behind by a process that has gone", () => {
    seed();
    lock(12345);
    expect(writer(() => false)({ file, changes: { budgets: [] } }).ok).toBe(true);
  });

  test("an unreadable lock counts as held", () => {
    seed();
    fs.writeFileSync(path.join(dir, "books.lock"), "{nope");
    expect(openBy({ fs, path, file })).not.toBeNull();
  });

  test("the browser's copy for Claude", () => {
    seed({ app: "canopy-budget", schema: 1, mirror: true, data: { budgets: [] } });
    expectUntouched(writer()({ file, changes: { budgets: [{ id: "x" }] } }), /web app's copy/);
  });

  test("a file that moved since the change was worked out", () => {
    const stat = seed();
    fs.writeFileSync(file, JSON.stringify({ app: "canopy-budget", schema: 1, data: { budgets: [{ id: "someone else's edit" }] } }));
    fs.utimesSync(file, new Date(), new Date(stat.mtimeMs + 5000));
    expectUntouched(
      writer()({ file, readMtimeMs: stat.mtimeMs, readSize: stat.size, changes: { budgets: [] } }),
      /changed while/
    );
    expect(readFile().data.budgets).toEqual([{ id: "someone else's edit" }]);
  });

  test("a file from a newer build", () => {
    seed({ app: "canopy-budget", schema: 99, data: {} });
    expectUntouched(writer()({ file, changes: { budgets: [] } }), /newer version/);
  });

  test("a file that is not books", () => {
    fs.writeFileSync(file, "[1,2,3]");
    expectUntouched(writer()({ file, changes: { budgets: [] } }), /does not hold/);
  });
});

describe("whyNotWritable", () => {
  test("is null for an ordinary books file, and the same sentence a write would refuse with", () => {
    seed();
    expect(whyNotWritable({ fs, path, file, isAlive: () => true })).toBeNull();
    lock(12345);
    const reason = whyNotWritable({ fs, path, file, isAlive: () => true });
    expect(reason).toBe(writer(() => true)({ file, changes: {} }).error);
  });
});
