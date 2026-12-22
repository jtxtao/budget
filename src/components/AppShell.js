import { useState } from "react";
import { NavLink } from "react-router-dom";
import AddTransactionModal from "./AddTransactionModal";
import AskModal from "./AskModal";
import MoveMoneyModal from "./MoveMoneyModal";
import { TRANSACTION_KINDS } from "../contexts/TransactionsContext";
import { navigation } from "../navigation";
import { currentPeriod } from "../utils";
import Button from "./Button";
import { AUTH_STATUS, useAuth } from "../contexts/AuthContext";
import { SYNC_STATE, useSync } from "../contexts/SyncContext";
import { isDesktop } from "../storage";
import useTheme from "../hooks/useTheme";
import useBooksMirror from "../hooks/useBooksMirror";
import useClaudeConnector from "../hooks/useClaudeConnector";
import Elder from "./Elder";

// A door with an arrow leaving it: what "Sign out" wears below `sm`, where its
// words are what pushes the header onto a second line.
function SignOutIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" focusable="false">
      <path
        d="M6 2.5H3.5v11H6M10 5l3 3-3 3M13 8H6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The canopy: the header band, the same deep green in both modes, with the
 * Elder beside the name and account controls at the far end.
 */
export default function AppShell({ children }) {
  useTheme(); // applies data-theme to <html> on every render, regardless of which page is shown
  useBooksMirror(); // keeps the copy for Claude up to date on every page, once it is switched on
  useClaudeConnector(); // answers Claude's connector from this tab, once it is switched on
  const contentWidth = "max-w-[1600px]";

  return (
    <div className="min-h-screen bg-ledger">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-panel focus:px-3 focus:py-2 focus:text-chalk">
        Skip to content
      </a>
      <header className="bg-canopy">
        <div className={`mx-auto ${contentWidth} px-4 sm:px-6`}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-4 sm:gap-x-4 sm:pt-5">
            <div className="flex items-center gap-x-2.5 sm:gap-x-3.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-on-canopy-soft sm:h-11 sm:w-11">
                <Elder className="h-7 w-8 sm:h-9 sm:w-10" />
              </span>
              <span className="font-display text-xl text-on-canopy sm:text-2xl">Canopy Budget</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-3">
              <QuickEntry />
              <AccountControl />
            </div>
          </div>
          {/* **One row that scrolls, never a block that wraps.** Nine sections
              wrap to three rows on a phone, which pushes the page itself below
              the fold and makes the band the biggest thing on screen. A single
              scrolling strip keeps the header one line high at every width, and
              the negative margin lets it bleed to the screen edge so the last
              tab is visibly cut off rather than looking like the end of the
              list. `flex-wrap` returns once there is room for it. */}
          <nav
            aria-label="Sections"
            className="no-scrollbar -mx-4 mt-3 flex justify-start gap-x-6 overflow-x-auto px-4 sm:mx-0 sm:mt-4 sm:flex-wrap sm:gap-x-7 sm:overflow-visible sm:px-0"
          >
            {navigation.map(({ path, label, activeClass }) => (
              <NavLink
                key={path}
                to={path}
                end={path === "/"}
                className={({ isActive }) =>
                  `shrink-0 whitespace-nowrap border-b-[3px] pb-2.5 pt-1 font-sans text-sm transition-colors ${
                    isActive
                      ? `${activeClass} font-bold text-on-canopy`
                      : "border-transparent font-medium text-on-canopy-soft hover:border-on-canopy-soft/40 hover:text-on-canopy"
                  }`
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>
      {/* The bottom padding is for the entry bar that covers the foot of the
          page on a phone — without it the last row of every table sits under
          it. */}
      <main id="main-content" tabIndex={-1} className={`mx-auto ${contentWidth} px-4 pt-4 pb-28 sm:px-6 sm:py-9 sm:pb-9`}>{children}</main>
    </div>
  );
}

/**
 * Recording money, from every page.
 *
 * A receipt turns up while the household is looking at the plan, or the net
 * worth, or a retirement scenario — and having to walk to the register first is
 * the kind of friction that turns "log it now" into "log it later". So the one
 * entry form opens from the header wherever the reader is, and a transfer gets a
 * door of its own: moving money between two of the household's accounts is
 * common enough (a card payment, a top-up to savings) that a toggle inside the
 * form is one decision too many to make every time.
 *
 * The modal is **mounted only while open**, unlike the forms the pages keep
 * mounted: the header renders above every page and in suites with no stores
 * at all, and a closed dialog nobody asked for would put a second copy of every
 * field label on every page. Mounting it with `show` already true is still an
 * open — its re-seed effect runs on mount exactly as it does on a `show` flip.
 *
 * **On a phone the pair moves to a bar fixed across the foot of the screen**,
 * which is where a thumb is and where the two things a household does most
 * belong. It is the *same two buttons moved by CSS*, not a second copy rendered
 * under a `sm:hidden` — a copy would be two "Add transaction" buttons in the
 * accessibility tree at every width, since a media query is only a paint-time
 * fact and nothing in the DOM says which of the two is the live one.
 *
 * **"Ask" is the third door**: a sentence read by a model (`AskModal`), which
 * opens one of the two ordinary forms already filled in — this one, or
 * `MoveMoneyModal`. The model is the household's own either way — Ollama on the
 * desktop, or a hosted Claude/ChatGPT they bring a key to — so the door is here
 * in both builds; the dialog itself asks for a key, or points at Ollama, when
 * one is not set up yet.
 */
function QuickEntry() {
  const [kind, setKind] = useState(null);
  const [asking, setAsking] = useState(false);
  // What the assistant read, waiting in the form it belongs to. Held as the
  // resolved object rather than rebuilt, so the forms' re-seed effects see one
  // stable value for as long as they are open.
  const [drafted, setDrafted] = useState(null);
  const [moving, setMoving] = useState(null);

  const { user, status } = useAuth() ?? {};
  // Ask is always available on desktop (Ollama), when there is no auth context
  // (LOCAL_ONLY builds, the test environment), and while the session is still
  // resolving (CHECKING — so no flash for flagged users on page load). On the
  // web it is gated to the preview_testers group. The group is written into
  // app_metadata.groups by the custom JWT claims hook in Supabase; adjust the
  // field path here if the hook puts it somewhere else.
  const canAsk =
    isDesktop() ||
    !status ||
    status === AUTH_STATUS.LOCAL_ONLY ||
    status === AUTH_STATUS.CHECKING ||
    (user?.app_metadata?.groups?.includes("preview_testers") ?? false);

  return (
    <>
      <div className="fixed inset-x-0 bottom-0 z-30 flex gap-2 border-t border-on-canopy-soft/30 bg-canopy px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:static sm:z-auto sm:border-0 sm:bg-transparent sm:p-0">
        <Button
          variant="canopy"
          className="flex-1 rounded-full py-2.5 sm:flex-none sm:py-2"
          type="button"
          onClick={() => setKind(TRANSACTION_KINDS.OUTFLOW)}
        >
          <span aria-hidden="true">+</span>
          Add transaction
        </Button>
        <Button
          variant="canopy"
          className="flex-1 rounded-full py-2.5 sm:flex-none sm:py-2"
          type="button"
          onClick={() => setKind(TRANSACTION_KINDS.TRANSFER)}
        >
          <span aria-hidden="true">⇄</span>
          Transfer
        </Button>
        {canAsk && (
          <Button
            variant="canopy"
            className="flex-1 rounded-full py-2.5 sm:flex-none sm:py-2"
            type="button"
            onClick={() => setAsking(true)}
          >
            <span aria-hidden="true">✦</span>
            Ask
          </Button>
        )}
      </div>
      {kind != null && (
        <AddTransactionModal show defaultKind={kind} handleClose={() => setKind(null)} />
      )}
      {asking && canAsk && (
        <AskModal
          handleClose={() => setAsking(false)}
          onDraft={(resolved) => {
            setAsking(false);
            setDrafted(resolved);
          }}
          onMove={(resolved) => {
            setAsking(false);
            setMoving(resolved);
          }}
        />
      )}
      {drafted != null && (
        <AddTransactionModal
          show
          defaultKind={drafted.draft.kind}
          draft={drafted.draft}
          notes={drafted.notes}
          handleClose={() => setDrafted(null)}
        />
      )}
      {moving != null && (
        <MoveMoneyModal
          show
          period={currentPeriod()}
          seed={moving.seed}
          notes={moving.notes}
          handleClose={() => setMoving(null)}
        />
      )}
    </>
  );
}

/**
 * Where the books are being kept, and the way to change it.
 *
 * **Both hooks are optional here**, and that is deliberate rather than
 * defensive: `AppShell` renders in the page and app test suites, which mount
 * `AppProviders` directly with nothing above them.
 *
 * **Three states get something, and the distinction between the last two
 * matters.** Signed in shows the account and the ways out of it. `GUEST` — a
 * configured build whose user chose to stay local — says so and offers sync,
 * because they were given the choice and may want the other answer. `LOCAL_ONLY`
 * says the same thing and offers *nothing*, because it is a fact about the
 * build: there is no account server configured, so a "turn on sync" button
 * there has exactly one possible outcome, which is an error message explaining
 * that it cannot.
 */
function AccountControl() {
  const { status, email, signOut, stopSyncing, leaveLocalMode } = useAuth() ?? {};
  const { syncState } = useSync() ?? {};

  const local = status === AUTH_STATUS.GUEST || status === AUTH_STATUS.LOCAL_ONLY;

  if (local) {
    if (status !== AUTH_STATUS.GUEST) return null;
    return (
      <Button variant="canopy" size="sm" type="button" onClick={leaveLocalMode}>
        Turn on sync
      </Button>
    );
  }

  if (!email) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-3">
      <SyncBadge state={syncState} />
      {isDesktop() && (
        <Button variant="canopy" size="sm" type="button" onClick={stopSyncing}>
          Stop syncing
        </Button>
      )}
      <Button
        variant="canopy"
        className="gap-2 rounded-full max-sm:px-2.5 sm:rounded-lg sm:px-2 sm:py-1 sm:text-label"
        type="button"
        title="Sign out"
        onClick={signOut}
      >
        <span className="sm:hidden">
          <SignOutIcon />
        </span>
        <span className="sr-only sm:not-sr-only">Sign out</span>
      </Button>
    </div>
  );
}

/**
 * Says something only when there is something to say.
 *
 * A permanent "Saved" badge is a light that is always on, which is a light
 * nobody reads. Idle shows nothing; the two states worth interrupting for are
 * "still going" and "not landing".
 *
 * **The slot is always there, and always as wide as its widest message.** Both
 * labels sit in one grid cell and only visibility changes, so a badge coming
 * and going cannot reflow the header — before this, every save shoved the
 * account controls and the dark-mode switch sideways and back. The live region
 * stays mounted for the same reason a screen reader needs it to: a status that
 * appears with its own container is often not announced at all.
 *
 * Below `sm` each label is a dot — pulsing while saving, rust when not landing —
 * with the words kept for a screen reader and the `title`, because two words of
 * reserved width are what pushes a phone's header onto a second line.
 */
function SyncBadge({ state }) {
  const saving = state === SYNC_STATE.SAVING;
  const offline = state === SYNC_STATE.OFFLINE;

  return (
    <span role="status" className="inline-grid items-center">
      <span
        aria-hidden={!saving}
        className={`col-start-1 row-start-1 text-center font-mono sm:px-2 sm:py-0.5 text-label uppercase text-on-canopy-soft ${
          saving ? "" : "invisible"
        }`}
      >
        <span className="sr-only sm:not-sr-only">Saving…</span>
        <span
          aria-hidden="true"
          className="block h-2 w-2 animate-pulse rounded-full bg-on-canopy-soft sm:hidden"
        />
      </span>
      <span
        aria-hidden={!offline}
        title={`Your edits are safe ${
          isDesktop() ? "on this computer" : "in this browser"
        } and will be sent when the connection is back.`}
        className={`col-start-1 row-start-1 text-center sm:rounded-lg sm:border sm:border-on-canopy-rust/60 sm:px-2 sm:py-0.5 text-label uppercase text-on-canopy-rust ${
          offline ? "" : "invisible"
        }`}
      >
        <span className="sr-only sm:not-sr-only">Not saved</span>
        <span
          aria-hidden="true"
          className="block h-2 w-2 rounded-full bg-on-canopy-rust sm:hidden"
        />
      </span>
    </span>
  );
}
