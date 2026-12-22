import { SERVER_INSTRUCTIONS, TOOLS } from "../mcp/tools";
import { WRITE_INSTRUCTIONS, WRITE_TOOLS } from "../mcp/writeTools";
import { MAX_RESPONSE_CHARS, REQUEST_EVENT, RESPONSE_EVENT, TOPIC_PREFIX } from "./protocol";

/**
 * What the web connector's relay serves without asking the tab: the tool list,
 * the instructions, and the wire's names.
 *
 * The relay runs on Vercel as plain Node and cannot load `src/` — JSX in `.js`
 * files, the whole app behind every hook — so this is written out once, to
 * `api/_lib/connector.json`, by `npm run connector:manifest`, and
 * `manifest.test.js` fails when the committed file no longer matches the tools.
 * Tools are listed even with no tab open, so Claude can be connected before the
 * app is; a call is what needs the tab.
 *
 * The write tools are always listed. Whether a change is allowed is the
 * household's switch in the app, on the device that answers, and a write tool
 * called while it is off is refused there with a sentence that says where to
 * turn it on.
 */

const CONNECTOR_NOTE = `How this connector works: the books live encrypted on the server, and only a browser where the household has Canopy Budget open and unlocked can read them. Every call is answered by that open tab. If no tab is open, a call fails with a sentence saying so: tell the household to open Canopy Budget in a browser (and turn on the Claude connector in Settings there), then try again. Figures are as of the moment of the call.`;

export function connectorManifest() {
  const instructions = [
    SERVER_INSTRUCTIONS.replace(/^Read-only access/, "Access")
      .replace(/ Nothing here can change the books\./, "")
      // The paragraph about a file's age is the desktop's; a tab is always current.
      .replace(/\n\nHow current the books are:[^\n]*/, "")
      // "books_overview" stays the first call; it reports what the tab holds.
      .trim(),
    CONNECTOR_NOTE,
    WRITE_INSTRUCTIONS.replace(/^Writing is switched on: the tools/, "The tools")
      .replace(
        /\n- The desktop app keeps the books in memory[^\n]*/,
        "\n- Changes only work while the household has switched on \"Let Claude make changes\" in the app's Settings; otherwise a write tool is refused with a sentence saying so.\n- There is no backup file on the web: every change is saved to the household's account like an edit in the app. For anything large, preview with dryRun first."
      )
      .replace(/\n- Every applied change saves a backup copy of the books file first; the result names it\. Say what you changed, with the figures from the result\./, "\n- Say what you changed, with the figures from the result."),
  ].join("\n\n");

  const describe = (tool, write) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      title: tool.title,
      readOnlyHint: !write,
      destructiveHint: write ? !tool.name.startsWith("add_") : false,
      idempotentHint: !write,
      // The tab is reached over the network, but the books are the household's own.
      openWorldHint: false,
    },
  });

  return {
    protocol: { topicPrefix: TOPIC_PREFIX, requestEvent: REQUEST_EVENT, responseEvent: RESPONSE_EVENT, maxResponseChars: MAX_RESPONSE_CHARS },
    instructions,
    tools: [...TOOLS.map((tool) => describe(tool, false)), ...WRITE_TOOLS.map((tool) => describe(tool, true))],
  };
}
