import { backupPayload, documentsIn, FILE_SCHEMA, LOCK_FILE, writePrivate } from "../../electron/books";

/**
 * The one place the MCP server writes the books file, and everything it checks
 * before it does.
 *
 * `writeTools.js` decides *what* changes, with the app's own mutators, and hands
 * over the documents that moved. This decides *whether the file may take them*
 * and lands them the way the shell does — temp file then rename, owner-only —
 * with `electron/books.js`' own `writePrivate`, so the two writers of one file
 * cannot come to disagree about how it is written.
 *
 * In order, a write is refused when:
 *
 *   1. **The desktop app has the books open.** It holds them in memory for the
 *      whole session and writes them back whole, so an edit made underneath it
 *      would be overwritten at its next save with nobody told. `books.lock`
 *      beside the file says so; a lock whose process is gone (a crash) is stale
 *      and ignored.
 *   2. **The file is the browser's copy for Claude.** The web app rewrites that
 *      file whenever its books change, so a change written into it would last
 *      until the next keystroke and never reach the books themselves.
 *      `booksMirror.js` stamps the copy `mirror: true`, and this reads the stamp.
 *   3. **The file moved since it was read.** The change was worked out against
 *      the books as read at the start of the call; if something wrote the file
 *      since, applying it would undo whatever that was.
 *   4. **The file is from a newer build**, the reader's rule: what this build
 *      does not fully understand it does not rewrite either.
 *
 * Then a **backup** — the file as it stood, through `backupPayload` so no
 * account's cached key is copied into it — into `books.mcp-backups/` beside the
 * file, the newest `KEEP_BACKUPS` kept. One per change rather than one per
 * session (the shell's rule for `books.bak.json`), because each change here is
 * a separate request the household may want to take back on its own.
 *
 * Only the keys it is handed change. Everything else in the file — other
 * households' caches, the device's keys, UI flags, the stamp — is written back
 * exactly as it was read.
 *
 * Everything that touches the disk or the clock is injected, so the suite can
 * drive every branch over a real temporary folder.
 */

export const BACKUP_DIR = "books.mcp-backups";
export const KEEP_BACKUPS = 20;

/** Whether a process is still running, by pid. */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, and belongs to someone this process may not signal.
    return error?.code === "EPERM";
  }
}

/**
 * The desktop app's claim on the books beside `file`, or null when there is
 * none or it is stale.
 */
export function openBy({ fs, path, file, isAlive = processAlive }) {
  const lock = path.join(path.dirname(file), LOCK_FILE);
  let held;
  try {
    held = JSON.parse(fs.readFileSync(lock, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    // A lock that exists and cannot be read is still a lock: refusing is the
    // answer that cannot lose an edit.
    return { pid: null, since: null };
  }
  if (!isAlive(held?.pid)) return null;
  return { pid: held.pid, since: held.since ?? null };
}

/**
 * Why `file` cannot take a write right now, or null when it can.
 *
 * The checks that do not depend on the change itself — whether the desktop app
 * has the file open, whether it is the browser's copy, whether it is from a
 * newer build — so a dry run can say up front that the real call would be
 * refused, and the real call refuses for the same reasons in the same words.
 */
export function whyNotWritable({ fs, path, file, isAlive = processAlive }) {
  if (openBy({ fs, path, file, isAlive })) {
    return (
      "Canopy Budget is open, and it keeps the books in memory while it is: a change written now " +
      "would be lost the next time the app saves. Close the app, then ask again."
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return error instanceof SyntaxError
      ? "The books file is not valid JSON, so it was left alone."
      : `Cannot read the books file at ${file}.`;
  }
  return whyNotBooks(parsed);
}

function whyNotBooks(parsed) {
  if (parsed && typeof parsed === "object" && parsed.mirror === true) {
    return (
      "This file is the web app's copy for Claude, which the browser rewrites whenever the books " +
      "change, so a change written here would not reach the books. Make the change in the app, or " +
      "point the server at an exported books file and import it afterwards."
    );
  }
  if (parsed && typeof parsed === "object" && Number(parsed.schema) > FILE_SCHEMA) {
    return "The books file was written by a newer version of the app. Rebuild the MCP server.";
  }
  if (!documentsIn(parsed)) return "The file does not hold a set of books.";
  return null;
}

export function createBooksWriter({ fs, path, now = () => new Date(), isAlive = processAlive }) {
  /**
   * Put `changes` (key → document, bare keys) into the local books in `file`.
   *
   * `readMtimeMs` and `readSize` are the file's mtime and size when the books
   * the change was worked out from were read. Returns `{ ok, error }` or `{ ok: true, backup, modifiedAt }`.
   */
  return function write({ file, readMtimeMs, readSize, changes }) {
    if (openBy({ fs, path, file, isAlive })) {
      return { ok: false, error: whyNotWritable({ fs, path, file, isAlive }) };
    }

    let raw;
    let stat;
    try {
      stat = fs.statSync(file);
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return { ok: false, error: `Cannot read the books file at ${file}.` };
    }

    if (
      (readMtimeMs != null && stat.mtimeMs !== readMtimeMs) ||
      (readSize != null && stat.size !== readSize)
    ) {
      return {
        ok: false,
        error: "The books file changed while this was being worked out, so nothing was written. Ask again.",
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The books file is not valid JSON, so it was left alone." };
    }
    const refused = whyNotBooks(parsed);
    if (refused) return { ok: false, error: refused };
    const data = documentsIn(parsed);

    const at = now();
    let backup;
    try {
      backup = takeBackup({ fs, path, file, raw, at });
    } catch (error) {
      return {
        ok: false,
        error: `Could not save a backup before writing, so nothing was written: ${error?.message ?? error}`,
      };
    }

    const nextData = { ...data, ...changes };
    // A bare map stays a bare map; an envelope stays the envelope it was, with
    // only its documents and its write time new.
    const isEnvelope = data !== parsed;
    const next = isEnvelope ? { ...parsed, writtenAt: at.toISOString(), data: nextData } : nextData;

    try {
      writePrivate(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      return { ok: false, error: `Could not write the books file: ${error?.message ?? error}` };
    }

    let modifiedAt = at.toISOString();
    try {
      modifiedAt = new Date(fs.statSync(file).mtimeMs).toISOString();
    } catch {
      /* the write landed; when exactly is a detail */
    }
    return { ok: true, backup, modifiedAt };
  };
}

function takeBackup({ fs, path, file, raw, at }) {
  const dir = path.join(path.dirname(file), BACKUP_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = path.basename(file, path.extname(file));
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = path.join(dir, `${base}-${stamp}.json`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(dir, `${base}-${stamp}-${n}.json`);
  writePrivate(target, backupPayload(raw));

  // Oldest first by name, which is by time: the stamp is ISO and fixed-width.
  const ours = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}-`) && name.endsWith(".json"))
    .sort();
  for (const name of ours.slice(0, Math.max(0, ours.length - KEEP_BACKUPS))) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
  return target;
}
