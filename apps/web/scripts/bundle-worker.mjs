// Bundles the run worker into one self-contained Netlify background function.
// Netlify's own packager copies workspace packages as raw TypeScript without their own workspace
// dependencies, so the function crashed on load ("Cannot find package '@silmas/exec'"). Bundling
// here inlines every @silmas/* package and npm dependency into a single file.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

for (const name of ["execute-run-background", "ai-check", "sweep-runs"])
await build({
  entryPoints: [here(`../netlify/worker/${name}.mts`)],
  outfile: here(`../netlify/functions/${name}.mjs`),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  logLevel: "warning",
  // No require/__filename/__dirname shim here: Netlify's packager bundles this file once more and
  // adds its own, and a second copy is a duplicate declaration that crashes the function on load.
});
console.log("bundled the Netlify functions: execute-run-background, ai-check, sweep-runs");
