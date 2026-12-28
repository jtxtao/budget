/**
 * Write `api/_lib/connector.json`: the web connector relay's tool list,
 * instructions and wire names, taken from `src/connector/manifest.js`.
 *
 * The relay is plain Node on Vercel and cannot load `src/`, so the list is
 * written out here and committed. `src/connector/manifest.test.js` fails when
 * the committed file has fallen behind the tools; this is the fix.
 *
 * Run by `npm run connector:manifest`.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const out = path.join(root, "api", "_lib", "connector.json");

async function main() {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canopy-manifest-"));
const bundle = path.join(dir, "manifest.cjs");
await esbuild.build({
  entryPoints: [path.join(root, "src", "connector", "manifest.js")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  loader: { ".js": "jsx" },
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "stub-supabase",
      setup(build) {
        build.onResolve({ filter: /supabaseClient(\.js)?$/ }, () => ({
          path: path.join(root, "mcp", "supabaseStub.js"),
        }));
      },
    },
  ],
  logLevel: "error",
});

const manifest = require(bundle).connectorManifest();
fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
fs.rmSync(dir, { recursive: true, force: true });
console.log(`Wrote ${path.relative(root, out)}: ${manifest.tools.length} tools.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
