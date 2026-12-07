// Builds server/public/openmed/guard.js (served by the Rx Clinic worker as a static file).
// Run: cd openmed-guard && npm install --ignore-scripts && npm run build — then commit the output.
import { build } from "esbuild";
import fs from "node:fs";
const out = new URL("../server/public/openmed/", import.meta.url).pathname;
fs.mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["guard.js"], bundle: true, format: "esm", platform: "browser", target: "es2022", minify: true,
  outfile: out + "guard.js", legalComments: "eof",
  external: ["https://*", "node:*", "crypto", "fs", "fs/promises", "path", "url", "os", "module", "sharp", "onnxruntime-node"],
  logLevel: "warning",
});
console.log("built", out + "guard.js");
