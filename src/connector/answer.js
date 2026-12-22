import { callTool, TOOLS } from "../mcp/tools";
import { callWriteTool, WRITE_TOOLS } from "../mcp/writeTools";
import { MAX_RESPONSE_CHARS } from "./protocol";

/**
 * One request from Claude, answered over the books this tab holds.
 *
 * The same `callTool` and `callWriteTool` the desktop server runs — the same
 * hooks for every figure, the same mutators for every change — over the books
 * as this tab has them, which is the only place they exist unsealed. Nothing
 * here touches storage: a change comes back as `write`, the documents that
 * moved, for the responder to apply.
 *
 * `context` is `{ documents, today, allowWrites, canWrite, books }`:
 * `allowWrites` is the household's own switch on this device, `canWrite` false
 * for a viewer of a shared household, whose changes the server would refuse.
 *
 * Returns `{ ok, text, write }` — `text` the answer as Claude reads it (JSON for
 * a result, a sentence for a refusal), `write` the documents to apply, or null.
 */
export function answerRequest(request, context) {
  const name = request?.name;
  // `books` chooses between sets of books in the desktop file; a tab has one.
  const { books: _ignored, ...args } = request?.arguments ?? {};
  const source = { how: "web app (open in a browser)", books: context.books ?? null };

  if (TOOLS.some((tool) => tool.name === name)) {
    const outcome = callTool(name, args, { documents: context.documents, today: context.today, source });
    return outcome.ok ? sized(outcome.result) : refused(outcome.error);
  }

  if (WRITE_TOOLS.some((tool) => tool.name === name)) {
    if (!context.allowWrites) {
      return refused(
        "Changes are switched off for the Claude connector. The household can turn on \"Let Claude make changes\" in Canopy Budget's Settings, on the device that has the app open."
      );
    }
    if (!context.canWrite) {
      return refused("This household is shared with you as a viewer, so its books cannot be changed from here.");
    }
    const outcome = callWriteTool(name, args, { documents: context.documents, today: context.today, source });
    if (!outcome.ok) return refused(outcome.error);
    const answer = sized(outcome.result);
    return answer.ok && outcome.apply ? { ...answer, write: outcome.write } : answer;
  }

  return refused(`No tool named "${name}".`);
}

function refused(error) {
  return { ok: false, text: error, write: null };
}

function sized(result) {
  const text = JSON.stringify(result);
  if (text.length > MAX_RESPONSE_CHARS) {
    return refused("That answer is too long to send back. Ask for less: a shorter date range, a smaller limit, or one category.");
  }
  return { ok: true, text, write: null };
}
