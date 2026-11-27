import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: [resolve(projectRoot, "src/server/index.ts")],
  outfile: resolve(projectRoot, "dist/server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // `node:sqlite` ships with the embedded runtime (Node >= 22.5) but is not a
  // bundler dependency: it is loaded lazily and may legitimately be absent on
  // Node 20.19, so it must stay a runtime import.
  external: ["node:sqlite"],
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
  banner: {
    js: "import { createRequire as __clCreateRequire } from 'node:module'; const require = __clCreateRequire(import.meta.url);",
  },
});
