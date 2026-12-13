# The MCP server

Read this before touching `src/mcp/` or `mcp/`, or before adding a cross-store hook (it may need a tool).

The household's books, read-only, for Claude Desktop: a local stdio MCP server that answers questions about spending, envelopes, net worth and trends **with the app's own calculations**. It is the analysis half of what "Ask" deliberately is not — "Ask" turns a sentence into one of the app's forms and sends no amounts anywhere; this sends figures to Claude because the household installed it to do exactly that.

## Where the books come from

**The desktop app's own file, read and never written.** `src/mcp/booksSource.js` finds `books.json` where Electron puts `userData` for `productName` (`%APPDATA%\Canopy Budget`, `~/Library/Application Support/Canopy Budget`, `$XDG_CONFIG_HOME` or `~/.config/Canopy Budget`), then the pre-rename `LEGACY_APP_DIR` beside it — the order `electron/books.js` adopts them in, and with its `documentsIn` and constants imported rather than copied, so the two readers cannot disagree about one file. `CANOPY_BOOKS` (or the extension's `books_path` setting, arriving as `CANOPY_BOOKS_PATH`) points it at an exported books file instead. No Supabase: the server copy is sealed under a key the server never holds, and opening it here would mean the books password in a Node process — the desktop file and an export cover both builds without that.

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

## Delivery

- **The bundle.** `mcp/index.js` is only the protocol: the low-level `Server`, plain JSON Schema with no zod, every tool annotated `readOnlyHint`, an optional `books` argument on each, and compact JSON results. `mcp/build.js` bundles it with esbuild into `mcp/dist/server.cjs` (gitignored). It swaps `src/supabaseClient.js` for `mcp/supabaseStub.js`, so no account-server code ships, and it fails the build if anything imports `@supabase/*`.
- **The extension.** `npm run mcp:pack` makes `mcp/dist/canopy-budget.mcpb` from `mcp/manifest.json`. Claude Desktop installs it by double-click and supplies Node itself. The manifest says `tools_generated` rather than listing the tools, so the list exists only in `tools.js`.
- **Rebuild when the app changes.** The server is built from this repo's `src/`, so a store or hook change reaches it only when it is rebuilt.

## Tests

- `src/mcp/booksSource.test.js`: finding the file, reading it, splitting it into scopes, and keeping secrets out.
- `headless.test.js`: parity with the app, and nothing written.
- `present.test.js`: units and names.
- `tools.test.js`: every tool over the dev household and over empty books, arguments refused with a sentence, and the identity closing in dollars.
- `npm run mcp:smoke` builds the bundle and drives it over stdio with the SDK's own client. It checks:
  - every tool against a fixture file that holds two scopes and planted secrets;
  - that the file's mtime is unchanged afterwards;
  - that the bundle contains no Supabase code.

**Adding a cross-store hook means deciding whether it is a tool.** Not every hook should be one. `useDashboard`, for example, only arranges figures that the tools already report. But a hook that owns a definition a household would ask about belongs in `TOOLS`. Otherwise Claude will be asked the question and will answer it by re-deriving the maths by hand.
