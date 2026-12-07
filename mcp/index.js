/**
 * The Canopy Budget MCP server: the household's books, read-only, for Claude.
 *
 * A stdio server for Claude Desktop. Everything with an opinion lives in
 * `src/mcp/` where the app's own Jest and ESLint reach it; this file is only
 * the protocol — which books to read, and how a tool's answer travels.
 * `.claude/MCP.md` has the design.
 *
 * Bundled by `build.js` into one file with no dependencies, so the extension
 * Claude Desktop installs carries no `node_modules`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { chooseScope, createBooksReader, locateBooks } from "../src/mcp/booksSource";
import { callTool, PROMPTS, SERVER_INSTRUCTIONS, TOOLS } from "../src/mcp/tools";
import { todayISO } from "../src/utils";

const VERSION = process.env.CANOPY_MCP_VERSION || "0.1.0";

const read = createBooksReader({
  fs,
  locate: () =>
    locateBooks({
      fs,
      path,
      env: process.env,
      platform: process.platform,
      homedir: os.homedir(),
      // Set by the extension's own setting. Left blank, it may arrive empty or
      // as the unfilled placeholder itself; either means "find the books".
      explicitPath: /^\$\{.*\}$/.test(process.env.CANOPY_BOOKS_PATH ?? "")
        ? null
        : process.env.CANOPY_BOOKS_PATH,
    }),
});

const BOOKS_ARG = {
  type: "string",
  description:
    "Which set of books to read, by the id books_overview lists. Only needed when the file holds more than one.",
};

const server = new Server(
  { name: "canopy-budget", title: "Canopy Budget", version: VERSION },
  { capabilities: { tools: {}, prompts: {} }, instructions: SERVER_INSTRUCTIONS }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, books: BOOKS_ARG },
    },
    annotations: {
      title: tool.title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs = {} } = request.params;
  const { books: requested, ...args } = rawArgs ?? {};

  const source = read();
  if (!source.ok) return failure(source.error);

  const available = source.scopes.map(({ id, label }) => ({ id, label }));
  const chosen = chooseScope(source.scopes, typeof requested === "string" ? requested : null);

  if (!chosen.ok) {
    // The overview still answers when there is a choice to make, because it is
    // where the choice is made — it lists what there is to choose from.
    if (name === "books_overview" && source.scopes.length > 1 && !requested) {
      return success({
        today: todayISO(),
        source: { file: source.file, how: source.how, modifiedAt: source.modifiedAt },
        books: available,
        note: chosen.error,
      });
    }
    return failure(chosen.error);
  }

  const outcome = callTool(name, args, {
    documents: chosen.scope.documents,
    today: todayISO(),
    source: {
      file: source.file,
      how: source.how,
      modifiedAt: source.modifiedAt,
      books: chosen.scope.id,
      booksLabel: chosen.scope.label,
      available,
    },
  });
  return outcome.ok ? success(outcome.result) : failure(outcome.error);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({
    name,
    title,
    description,
    arguments: args,
  })),
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const prompt = PROMPTS.find((p) => p.name === request.params.name);
  if (!prompt) throw new Error(`No prompt named "${request.params.name}".`);
  return {
    description: prompt.description,
    messages: [
      { role: "user", content: { type: "text", text: prompt.text(request.params.arguments ?? {}) } },
    ],
  };
});

// Compact JSON: the result is read by a model, and indentation is tokens.
function success(result) {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function failure(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// Never write to stdout except through the transport — it *is* the protocol.
console.log = console.error;
console.warn = console.error;
console.info = console.error;

server.connect(new StdioServerTransport()).catch((error) => {
  console.error("Canopy Budget MCP server failed to start:", error);
  process.exit(1);
});
