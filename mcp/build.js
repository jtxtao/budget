/**
 * Bundle the MCP server into one dependency-free file: `mcp/dist/server.cjs`.
 *
 * `src/` is the app's own code — JSX in `.js` files, ES modules — so it is
 * compiled here exactly as far as Node needs and no further. Two substitutions
 * make the bundle what the server promises to be:
 *
 *   - `src/supabaseClient.js` becomes `supabaseStub.js`, so no account-server
 *     code is in the bundle at all.
 *   - `process.env.NODE_ENV` is "production", which folds the dev-only branches
 *     (the demo seed among them) out of it.
 *
 * Run by `npm run mcp:build`; `npm run mcp:pack` builds and then packs the
 * Claude Desktop extension from this folder.
 */
const path = require("path");
const fs = require("fs");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const outfile = path.join(__dirname, "dist", "server.cjs");

const stubSupabase = {
  name: "stub-supabase",
  setup(build) {
    build.onResolve({ filter: /supabaseClient(\.js)?$/ }, () => ({
      path: path.join(__dirname, "supabaseStub.js"),
    }));
    // Belt and braces: nothing else imports the library today, and if
    // something ever does, the build fails here instead of shipping it.
    build.onResolve({ filter: /^@supabase\// }, (args) => ({
      errors: [{ text: `${args.importer} imports ${args.path}; the MCP bundle must not.` }],
    }));
  },
};

const version = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8")).version;

esbuild
  .build({
    entryPoints: [path.join(__dirname, "index.js")],
    outfile,
    bundle: true,
    platform: "node",
    target: "node18",
    format: "cjs",
    loader: { ".js": "jsx" },
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.CANOPY_MCP_VERSION": JSON.stringify(version),
    },
    plugins: [stubSupabase],
    absWorkingDir: root,
    legalComments: "none",
    logLevel: "info",
  })
  .catch(() => process.exit(1));
