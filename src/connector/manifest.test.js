import committed from "../../api/_lib/connector.json";
import { TOOLS } from "../mcp/tools";
import { WRITE_TOOLS } from "../mcp/writeTools";
import { connectorManifest } from "./manifest";

/**
 * The relay serves `api/_lib/connector.json` without loading `src/`, so the
 * committed file has to be exactly what the tools say now. When this fails,
 * run `npm run connector:manifest` and commit the result.
 */
test("the relay's committed manifest matches the tools", () => {
  expect(committed).toEqual(JSON.parse(JSON.stringify(connectorManifest())));
});

test("every tool is listed once, the write tools marked as writes", () => {
  const { tools } = connectorManifest();
  expect(tools.map((t) => t.name)).toEqual([...TOOLS, ...WRITE_TOOLS].map((t) => t.name));
  for (const tool of tools) {
    const write = WRITE_TOOLS.some((t) => t.name === tool.name);
    expect(tool.annotations.readOnlyHint).toBe(!write);
  }
});

test("the instructions are the connector's: no desktop file, no read-only claim", () => {
  const { instructions } = connectorManifest();
  expect(instructions).not.toMatch(/Read-only|Nothing here can change|books file|desktop app keeps/);
  expect(instructions).toMatch(/open tab/);
  expect(instructions).toMatch(/dryRun/);
});
