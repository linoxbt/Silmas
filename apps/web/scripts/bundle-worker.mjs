// Bundles the run worker into one self-contained Netlify background function.
// Netlify's own packager copies workspace packages as raw TypeScript without their own workspace
// dependencies, so the function crashed on load ("Cannot find package '@silmas/exec'"). Bundling
// here inlines every @silmas/* package and npm dependency into a single file.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

await build({
  entryPoints: [here("../netlify/worker/execute-run-background.mts")],
  outfile: here("../netlify/functions/execute-run-background.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  logLevel: "warning",
  // CommonJS dependencies inside an ES module bundle need require, __filename and __dirname
  banner: {
    js: [
      "import { createRequire as __silmasCreateRequire } from 'node:module';",
      "import { fileURLToPath as __silmasFileURLToPath } from 'node:url';",
      "import { dirname as __silmasDirname } from 'node:path';",
      "const require = __silmasCreateRequire(import.meta.url);",
      "const __filename = __silmasFileURLToPath(import.meta.url);",
      "const __dirname = __silmasDirname(__filename);",
    ].join("\n"),
  },
});
console.log("bundled netlify/functions/execute-run-background.mjs");
