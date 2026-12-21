# The MCP server

Read this before touching `src/mcp/` or `mcp/`, or before adding a cross-store hook (it may need a tool).

The household's books for Claude Desktop: a local stdio MCP server that answers questions about spending, envelopes, net worth and trends **with the app's own calculations** — and, only when the household switches it on, changes them **with the app's own mutators** (see "Changing the books"). It is the analysis half of what "Ask" deliberately is not — "Ask" turns a sentence into one of the app's forms and sends no amounts anywhere; this sends figures to Claude because the household installed it to do exactly that.

## Where the books come from

**The desktop app's own file, read — and written only when writes are on, and only while the app is closed.** `src/mcp/booksSource.js` finds `books.json` where Electron puts `userData` for `productName` (`%APPDATA%\Canopy Budget`, `~/Library/Application Support/Canopy Budget`, `$XDG_CONFIG_HOME` or `~/.config/Canopy Budget`), then the pre-rename `LEGACY_APP_DIR` beside it — the order `electron/books.js` adopts them in, and with its `documentsIn` and constants imported rather than copied, so the two readers cannot disagree about one file. `CANOPY_BOOKS` (or the extension's `books_path` setting, arriving as `CANOPY_BOOKS_PATH`) points it at an exported books file instead. No Supabase: the server copy is sealed under a key the server never holds, and opening it here would mean the books password in a Node process — the desktop file and an export cover both builds without that.

**The web version's books reach it through a copy the browser keeps** (`src/booksMirror.js`, switched on from Settings → "A copy for Claude", `ClaudeCopyPanel`). Chrome and Edge's File System Access API writes `serializeBooks(snapshotScope())`, the same envelope an export is, to a file the household picked, and again whenever a book key changes: `storage.js`'s `subscribeBookWrites` is told of every `writeKey` / `removeKey` on a key in `STORE_KEYS` ∪ `LEGACY_KEYS`, so a realtime row from another device is copied as readily as an edit in this tab. The file holds bare keys, so the server reads it as one set of books. The file handle is kept in IndexedDB, one per storage scope, so a second account on the browser never writes over the first one's file. Its permission may lapse between visits, and then the copy is **paused** until a click resumes it. The first write of each visit is unconditional, so the file's mtime, which every result reports as `source.modifiedAt`, means "last confirmed current", and `SERVER_INSTRUCTIONS` tells Claude to say so when that is old. Nothing new reaches the server and the books password stays in the browser; the cost is a plaintext file on disk, which the panel states before it is switched on. Safari and Firefox have no such API: an export is the route there, and it does not update itself.

**One file can hold several sets of books, and they are never merged.** The bare keys are the local books; each `hb:<uid>:<householdId>:<key>` is the plaintext local cache of an account the shell has signed into (the cache stays plaintext by design — `ACCOUNTS.md`). Each is offered as its own scope; with more than one and none named, every tool but `books_overview` refuses and names them, because whose books an answer describes is not a guess to make.

**An allow-list, never a deny-list.** The same file holds the cached master key, the outbox, a hosted assistant's API key (`assistConfig`), and a dozen UI flags. A scope's documents are exactly the keys in `STORE_KEYS` ∪ `LEGACY_KEYS`; everything else is dropped unread, so a secret somebody adds to the file later is excluded without anyone remembering to. A newer `schema` on the wrapper is refused, not half-read. The file is re-read when its mtime moves; the shell writes temp-then-rename, so a read never sees half a file.

## Why the figures are the app's figures

**No second implementation of any maths.** `src/mcp/headless.js` mounts the real `AppProviders` with `react-dom/server`'s `renderToString` over one scope's documents and reads the hooks inside it. It works because of the seam `storage.js` already has for the shell: `desktopBackend` is seeded *entirely* from `bridge.takeSnapshot()`, so installing a bridge whose snapshot is these books and whose write verbs do nothing gives every store exactly these books, through every migration, with nowhere to write. One render runs initialisers and `useMemo` — where stores read and hooks compute — and **no effects**, which is where stores persist. `headless.test.js` asserts the headless reading equals `renderHook` under `AppProviders` for the envelope, balance, report and net-worth hooks; if the server ever grows its own arithmetic, that is where it shows.

Two things in `tools.js` are aggregation rather than a hook, and both read `budgetLegs` so they count what the envelopes count: `payee_summary` (no hook groups by payee) and the `transactions` filter. `category_trend` is `useEnvelopes` read once per month, one render each.

## What a model is handed

**`src/mcp/present.js` is the one place units and names are decided**, applied to every tool alike:

- `…Cents` becomes `…Usd` as a number, and `…Bps` becomes `…Pct`. The books stay integer cents. This is the presentation step `formatCents` takes for a person, and the rename means the unit can't be misread.
- Every id gains its current name beside it (`budgetId` + `budgetName`), and keeps the id so one tool's answer can be the next one's argument. A dangling id gets no name, which is "inert but kept" read from the other side.

Each tool then trims what only a chart needs (per-day cells, amortisation tables, a card program's transfer partners). `SERVER_INSTRUCTIONS` explains the envelope model once, at connection.

**The privacy line, stated plainly.** Unlike "Ask", tool results reach Anthropic through Claude Desktop, and they include amounts, payees and balances. That is acceptable only because the household installed this to do exactly that. The extension's description says so, and nothing in the app turns it on.

## Changing the books

**Off unless switched on.** `CANOPY_ALLOW_WRITES` (the extension's "Allow changes" checkbox, `allow_writes`) must say so in so many words; anything else, including the unfilled placeholder, is off, and the server is then exactly the read-only one — the same tools, all `readOnlyHint`, the same instructions. On, `WRITE_TOOLS` (`src/mcp/writeTools.js`) are listed beside the read tools with `readOnlyHint: false` (and `destructiveHint` on everything but the `add_` tools), and `WRITE_INSTRUCTIONS` is appended to the server's instructions.

**No second set of rules.** `runMutation` in `headless.js` mounts the real `AppProviders` and calls the same mutators the app's forms call, so every `{ ok, error }`, every cascade (a deleted category's spend and funding move to Uncategorized), every transaction rule and every migration is the app's. `renderToString` cannot do this — it runs no effects, and effects are where stores persist — so this path uses `react-test-renderer`. Its root is a **legacy** root, which is what makes it synchronous without `act` (absent from React's production build, and the server is one): a `setState` outside a batch commits at once, and a fresh render flushes the effects the last one left pending. The bridge records writes; the books are read once settled after mount and once after the steps, and **only the keys the steps moved** are reported — never the mount's own migrations of every other document. `headless.test.js` asserts a mutation stores exactly what the same mutator stores in the app.

**What the tools add is the caller's discipline, not the store's.** Each tool's `plan` parses its arguments with the read tools' parsers and **checks that every id names a live record** before a step runs — the stores keep dangling references "inert but kept" on purpose, which is right for the app and wrong for a model that mistypes an id. Each step is `(stores, results) => result`, handed the stores as they stand now, so "find or add the payee, then the transaction naming them" never acts on a stale closure. Every tool takes `dryRun`; the `delete_` tools also need `confirm: true` and otherwise answer with the preview. `callWriteTool` never touches the disk: it answers with what moved (records added, changed — only the fields that changed — and removed, at most 20 a list with whole counts, in dollars and with names), the pool and each touched envelope before and after, and the documents to write. A dry run and a real run are the same computation, so a preview is exactly the change.

**Only `booksWriter.js` writes the file**, with `electron/books.js`' own `writePrivate` (temp then rename, owner-only), and it refuses, leaving the file untouched, when:

- **the desktop app has the books open.** It holds them in memory and writes them back whole, so an edit underneath it would be lost at its next save. `electron/books.js` writes `books.lock` (its pid) beside the file in `load()` and removes it in `release()`, called from `will-quit` after the last flush; a lock whose pid is gone is stale (a crash) and ignored, and one that cannot be read counts as held. A desktop build older than the lock writes none, so with an old build the household has to close the app themselves — the instructions tell Claude to say so.
- **the file is the browser's copy for Claude.** The web app rewrites it on every change. `booksMirror.js` stamps it `mirror: true` (import ignores the stamp), and the writer reads it.
- **the file moved since it was read** — mtime or size — because the change was worked out against that version.
- **it is from a newer build**, the reader's rule.
- **the books chosen are not the local ones.** A synced account's books are sealed on the server; the copy in the file is a cache the app refills, so `mcp/index.js` refuses writes to any scope but `local`.

Then it takes a **backup** — the file as it stood, through `backupPayload` so no account's cached key is copied — into `books.mcp-backups/` beside the file, keeping the newest twenty: one per change rather than the shell's one per session, because each change is a separate request someone may want to take back. Only the handed keys change; every other key in the file, secrets and other scopes included, is written back as it was read. Only `STORE_KEYS` are ever handed over, so nothing a render writes outside the books (a flag, a cache) can reach the file.

## Delivery

- **The bundle.** `mcp/index.js` is only the protocol: the low-level `Server`, plain JSON Schema with no zod, every read tool annotated `readOnlyHint` (and the write tools, when on, annotated as writes), an optional `books` argument on each, and compact JSON results. `mcp/build.js` bundles it with esbuild into `mcp/dist/server.cjs` (gitignored). It swaps `src/supabaseClient.js` for `mcp/supabaseStub.js`, so no account-server code ships, and it fails the build if anything imports `@supabase/*`.
- **The extension.** `npm run mcp:pack` makes `mcp/dist/canopy-budget.mcpb` from `mcp/manifest.json`. Claude Desktop installs it by double-click and supplies Node itself. Its two settings are the books file and "Allow changes", off by default. The manifest says `tools_generated` rather than listing the tools, so the list exists only in `tools.js`.
- **Rebuild when the app changes.** The server is built from this repo's `src/`, so a store or hook change reaches it only when it is rebuilt.

## Tests

- `src/mcp/booksSource.test.js`: finding the file, reading it, splitting it into scopes, and keeping secrets out.
- `headless.test.js`: parity with the app, and nothing written.
- `present.test.js`: units and names.
- `tools.test.js`: every tool over the dev household and over empty books, arguments refused with a sentence, and the identity closing in dollars.
- `writeTools.test.js`: every write tool previewed and applied over the dev household, the identity closing after each, deletes needing confirm, ids that name nothing refused before a mutator runs, the app's own refusals passed through, and only what moved handed over.
- `booksWriter.test.js`: over a real temporary folder — the refusals (an open app, a stale lock, the browser's copy, a file that moved, a newer build), the backup and its pruning, and every other key surviving.
- `electronBooks.test.js` covers the lock from the shell's side.
- `npm run mcp:smoke` builds the bundle and drives it over stdio with the SDK's own client. It checks:
  - every tool against a fixture file that holds two scopes and planted secrets;
  - that the file's mtime is unchanged afterwards;
  - that the bundle contains no Supabase code;
  - then, with writes on: a dry run and an unconfirmed delete leave the file alone, a real change lands and the read tools see it, every other key survives, a backup is taken, a synced account's cache is refused, and a live lock is refused.

**Adding a cross-store hook means deciding whether it is a tool.** Not every hook should be one. `useDashboard`, for example, only arranges figures that the tools already report. But a hook that owns a definition a household would ask about belongs in `TOOLS`. Otherwise Claude will be asked the question and will answer it by re-deriving the maths by hand.
