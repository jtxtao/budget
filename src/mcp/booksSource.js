import { LEGACY_KEYS, STORE_KEYS } from "../storage";
import { documentsIn, FILE_SCHEMA, LEGACY_APP_DIR } from "../../electron/books";

/**
 * The books, as the MCP server finds them on disk. Read here; written only by
 * `booksWriter.js`, and only when the household has switched writes on.
 *
 * The desktop shell keeps every document in one file, `books.json` in Electron's
 * `userData` folder, and that file holds more than one household's books: the
 * bare keys are the **local books**, and each `hb:<scope>:<key>` is the
 * plaintext local cache of an account the shell has signed into (the cache stays
 * plaintext by design — `.claude/ACCOUNTS.md`). Each of those is offered here as
 * a separate set of books, and nothing is ever merged across them.
 *
 * **An allow-list, never a deny-list.** The same file holds things that are not
 * books at all and must never reach a model: the device's cached master key,
 * the outbox, a hosted assistant's API key (`assistConfig`), and a dozen
 * dismissed-callout flags. A scope's documents are therefore exactly the keys in
 * `STORE_KEYS` and `LEGACY_KEYS` — the ones the books *are* — and every other key
 * is dropped unread, so a secret added to the file next year is excluded without
 * anyone remembering to exclude it.
 *
 * Everything that touches the disk is injected (`fs`, `path`, `env`, `platform`,
 * `homedir`), so the suite can exercise every branch without a real file.
 */

export const PRODUCT_NAME = "Canopy Budget";
export const BOOKS_FILE = "books.json";

/** The id the unscoped books are offered under. */
export const LOCAL_SCOPE_ID = "local";

const PREFIX = "hb:";
const BOOK_KEYS = new Set([...STORE_KEYS, ...LEGACY_KEYS]);

/**
 * Where Electron's `app.getPath("appData")` points, which `userData` is built
 * from by appending `productName`.
 */
export function appDataDir({ env, platform, homedir, path }) {
  if (platform === "win32") return env.APPDATA || path.join(homedir, "AppData", "Roaming");
  if (platform === "darwin") return path.join(homedir, "Library", "Application Support");
  return env.XDG_CONFIG_HOME || path.join(homedir, ".config");
}

/**
 * Which file to read, and why that one.
 *
 * An explicit path wins — `CANOPY_BOOKS`, or the extension's `booksPath`
 * setting, which is also how an exported books file is analysed. Otherwise the
 * shell's own file, and failing that the one in the folder the app used before
 * it was renamed, the same order `electron/books.js` adopts them in.
 */
export function locateBooks({ fs, path, env, platform, homedir, explicitPath }) {
  const chosen = (explicitPath || env.CANOPY_BOOKS || "").trim();
  if (chosen) return { ok: true, file: path.resolve(chosen), how: "configured" };

  const appData = appDataDir({ env, platform, homedir, path });
  const current = path.join(appData, PRODUCT_NAME, BOOKS_FILE);
  if (fs.existsSync(current)) return { ok: true, file: current, how: "desktop app" };

  const legacy = path.join(appData, LEGACY_APP_DIR, BOOKS_FILE);
  if (fs.existsSync(legacy)) return { ok: true, file: legacy, how: "desktop app (pre-rename folder)" };

  return {
    ok: false,
    error:
      `No books file found at ${current}. Open the Canopy Budget desktop app once, ` +
      "or point the server at an exported books file with the CANOPY_BOOKS setting.",
  };
}

/**
 * A file's text, split into the sets of books it holds.
 *
 * Returns `{ ok, scopes, error }`, where `scopes` is a list of
 * `{ id, label, documents }` — `documents` already narrowed to book keys only.
 */
export function readScopes(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The books file is not valid JSON." };
  }

  // A newer wrapper is refused rather than half-read: the figures from a file
  // this build does not fully understand would be wrong without saying so.
  if (parsed && typeof parsed === "object" && Number(parsed.schema) > FILE_SCHEMA) {
    return {
      ok: false,
      error: "The books file was written by a newer version of the app. Rebuild the MCP server.",
    };
  }

  const data = documentsIn(parsed);
  if (!data) return { ok: false, error: "The file does not hold a set of books." };

  const byScope = new Map();
  for (const [rawKey, value] of Object.entries(data)) {
    const { scope, key } = splitKey(rawKey);
    if (!BOOK_KEYS.has(key)) continue;
    if (!byScope.has(scope)) byScope.set(scope, {});
    byScope.get(scope)[key] = value;
  }

  const scopes = [...byScope.entries()]
    .filter(([, documents]) => Object.values(documents).some(hasContent))
    .map(([scope, documents]) => ({
      id: scope ?? LOCAL_SCOPE_ID,
      label: labelFor(scope),
      documents,
    }))
    // The local books first, then accounts in a stable order.
    .sort((a, b) =>
      a.id === LOCAL_SCOPE_ID ? -1 : b.id === LOCAL_SCOPE_ID ? 1 : a.id < b.id ? -1 : 1
    );

  return { ok: true, scopes };
}

/**
 * Pick one set of books — the one asked for, or the only one there is.
 *
 * With several and none named this refuses rather than choosing: which
 * household's books an answer describes is not a guess to make on anyone's
 * behalf.
 */
export function chooseScope(scopes, requested) {
  if (scopes.length === 0) {
    return { ok: false, error: "The books file holds no books yet." };
  }
  if (requested) {
    const match = scopes.find((scope) => scope.id === requested);
    if (match) return { ok: true, scope: match };
    return {
      ok: false,
      error: `No books named "${requested}". Available: ${scopes.map((s) => s.id).join(", ")}.`,
    };
  }
  if (scopes.length === 1) return { ok: true, scope: scopes[0] };
  return {
    ok: false,
    error:
      "The file holds more than one set of books; pass `books` to choose one of: " +
      scopes.map((s) => `${s.id} (${s.label})`).join("; ") +
      ".",
  };
}

/**
 * A reader that re-parses only when the file has changed.
 *
 * The shell writes by temp-file-and-rename, so a read can never land on half a
 * file — whatever is there is a whole version of the books, and an mtime change
 * is the signal that it is a newer one.
 */
export function createBooksReader({ fs, locate }) {
  let cache = null; // { file, mtimeMs, result }

  function read() {
    const located = locate();
    if (!located.ok) return located;

    let stat;
    try {
      stat = fs.statSync(located.file);
    } catch {
      return { ok: false, error: `Cannot read the books file at ${located.file}.` };
    }

    if (cache && cache.file === located.file && cache.mtimeMs === stat.mtimeMs) {
      return cache.result;
    }

    let text;
    try {
      text = fs.readFileSync(located.file, "utf8");
    } catch {
      return { ok: false, error: `Cannot read the books file at ${located.file}.` };
    }

    const parsed = readScopes(text);
    const result = parsed.ok
      ? {
          ok: true,
          file: located.file,
          how: located.how,
          modifiedAt: new Date(stat.mtimeMs).toISOString(),
          // Exact, for the write tools: a change is only written over the
          // version of the file it was worked out from.
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          scopes: parsed.scopes,
        }
      : parsed;
    cache = { file: located.file, mtimeMs: stat.mtimeMs, result };
    return result;
  }

  // After this server's own write. An mtime is only as fine as the filesystem
  // keeps it, and a write in the same tick as the read could otherwise leave
  // the old books cached under an unchanged time.
  read.invalidate = () => {
    cache = null;
  };
  return read;
}

/** `hb:<scope>:<key>` → `{ scope, key }`; a bare key has no scope. */
function splitKey(rawKey) {
  if (!rawKey.startsWith(PREFIX)) return { scope: null, key: rawKey };
  const rest = rawKey.slice(PREFIX.length);
  const cut = rest.lastIndexOf(":");
  if (cut <= 0) return { scope: null, key: null };
  return { scope: rest.slice(0, cut), key: rest.slice(cut + 1) };
}

function labelFor(scope) {
  if (scope == null) return "local books on this computer";
  if (scope === "guest") return "guest books";
  const [user, household] = scope.split(":");
  return household
    ? `synced account ${user.slice(0, 8)}…, household ${household.slice(0, 8)}…`
    : `synced account ${user.slice(0, 8)}…`;
}

/**
 * Whether a document holds anything — `booksFile.js`' rule: a store writes `[]`
 * on first render whether or not anyone has used it.
 */
function hasContent(value) {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}
