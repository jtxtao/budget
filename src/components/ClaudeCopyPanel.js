import { useState } from "react";
import Button from "./Button";
import useBooksMirror from "../hooks/useBooksMirror";
import { MIRROR_STATUS } from "../booksMirror";
import { isDesktop } from "../storage";

/**
 * A copy of the books for Claude Desktop, kept up to date by this browser.
 *
 * The switch for `src/booksMirror.js`. **Not shown in the desktop shell**,
 * whose books are already a file the extension finds on its own. Closed by
 * default beside `BooksFilePanel`, for its reason: it is set up once.
 *
 * What it says about privacy is said before the button, not after: the file is
 * plain text on this computer, and what Claude reads from it is sent to
 * Anthropic. Both are why this is off until somebody turns it on.
 */
export default function ClaudeCopyPanel({ mirror } = {}) {
  const { status, fileName, writtenAt, error, mirror: controller } = useBooksMirror(mirror);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  if (isDesktop()) return null;

  async function run(action) {
    setBusy(true);
    setProblem(null);
    const result = await action();
    setBusy(false);
    if (!result.ok && !result.canceled) setProblem(result.error);
  }

  const shown = problem ?? error;

  return (
    <section className="overflow-hidden rounded-2xl border border-edge bg-panel">
      <details>
        <summary className="cursor-pointer px-4 py-3 marker:text-chalk-soft">
          <span className="font-sans text-base font-semibold tracking-tight text-chalk">
            A copy for Claude
          </span>
          <span className="ml-3 text-label uppercase text-chalk-soft">
            {statusLabel(status)}
          </span>
        </summary>

        <div className="border-t border-edge">
          <p className="px-4 py-3 font-sans text-row leading-relaxed text-chalk-soft">
            The Canopy Budget extension for Claude Desktop reads a books file on this computer.
            Turn this on and this browser keeps one up to date whenever your books change, while
            the app is open. Then choose the same file in the extension's “Books file” setting.
            The file is plain text, readable by anyone who gets hold of it, and the figures
            Claude reads from it are sent to Anthropic when Claude uses them.
          </p>

          {status === MIRROR_STATUS.UNSUPPORTED && (
            <p className="border-t border-edge px-4 py-3 font-sans text-row leading-relaxed text-chalk-soft">
              This browser cannot keep a file up to date. Use Chrome or Edge on a computer, or
              export a file above and choose that in the extension instead. An export does not
              update itself.
            </p>
          )}

          {status === MIRROR_STATUS.OFF && (
            <div className="flex flex-wrap items-center gap-2 border-t border-edge px-4 py-3">
              <Button
                variant="primary"
                type="button"
                disabled={busy}
                onClick={() => run(() => controller.choose())}
              >
                Choose where to keep it…
              </Button>
            </div>
          )}

          {status === MIRROR_STATUS.ON && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-edge px-4 py-3">
              <p role="status" className="min-w-0 font-sans text-row text-chalk">
                Keeping <code className="font-mono">{fileName}</code> up to date
                {writtenAt ? `, last written ${formatTime(writtenAt)}` : ""}.
              </p>
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={busy}
                onClick={() => run(() => controller.stop())}
              >
                Stop keeping it
              </Button>
            </div>
          )}

          {status === MIRROR_STATUS.PAUSED && (
            <div className="border-t border-edge px-4 py-3">
              <p className="font-sans text-row leading-relaxed text-chalk-soft">
                Paused: the browser wants your permission again before it writes to{" "}
                <code className="font-mono text-chalk">{fileName}</code>. Choose “Allow on every
                visit” when it asks, and it will not ask again.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  type="button"
                  disabled={busy}
                  onClick={() => run(() => controller.resume())}
                >
                  Resume
                </Button>
                <Button
                  variant="outline"
                  type="button"
                  disabled={busy}
                  onClick={() => run(() => controller.stop())}
                >
                  Stop keeping it
                </Button>
              </div>
            </div>
          )}

          {status === MIRROR_STATUS.ERROR && (
            <div className="flex flex-wrap gap-2 border-t border-edge px-4 py-3">
              <Button
                variant="primary"
                type="button"
                disabled={busy}
                onClick={() => run(() => controller.choose())}
              >
                Choose where to keep it…
              </Button>
              <Button
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => run(() => controller.stop())}
              >
                Stop keeping it
              </Button>
            </div>
          )}

          {shown && (
            <p
              role="alert"
              className="border-t border-edge px-4 py-3 font-sans text-row leading-relaxed text-vermilion"
            >
              {shown}
            </p>
          )}
        </div>
      </details>
    </section>
  );
}

function statusLabel(status) {
  switch (status) {
    case MIRROR_STATUS.ON:
      return "On";
    case MIRROR_STATUS.PAUSED:
      return "Paused";
    case MIRROR_STATUS.ERROR:
      return "Stopped";
    case MIRROR_STATUS.UNSUPPORTED:
      return "Not in this browser";
    case MIRROR_STATUS.LOADING:
      return "";
    default:
      return "Off";
  }
}

function formatTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
