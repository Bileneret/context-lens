import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));
const outDir = resolve(projectRoot, "dist");
/** Where vite writes the entry document before it is renamed to `app.html`. */
const emitted = resolve(outDir, "index.html");

/**
 * Vite always emits the entry HTML under its source name (`index.html`), and
 * `vite-plugin-singlefile` inlines every script/style into that same document.
 * The plugin and resource contract require exactly `dist/app.html`, so the
 * emitted document is renamed once the bundle is written.
 */
function emitAppHtml() {
  return {
    name: "context-tally:emit-app-html",
    buildStart() {
      // A failed UI build must not leave a stale document behind, so the
      // previous artifacts are dropped before vite writes the new ones.
      rmSync(emitted, { force: true });
      rmSync(resolve(outDir, "app.html"), { force: true });
    },
    closeBundle() {
      if (!existsSync(emitted)) {
        throw new Error("context-tally: vite did not emit dist/index.html");
      }
      renameSync(emitted, resolve(outDir, "app.html"));

      // singlefile must leave nothing else behind; drop leftovers defensively
      // so `dist/` always contains exactly `server.mjs` and `app.html`.
      for (const name of ["assets", "chunks"]) {
        const leftover = resolve(outDir, name);
        if (existsSync(leftover)) {
          rmSync(leftover, { recursive: true, force: true });
        }
      }
      if (existsSync(outDir)) {
        const unexpected = readdirSync(outDir).filter(
          (name) => name !== "server.mjs" && name !== "app.html",
        );
        if (unexpected.length > 0) {
          console.warn(
            `[context-tally] unexpected files in dist/: ${unexpected.join(", ")}`,
          );
        }
      }
    },
  };
}

export default defineConfig({
  root: resolve(projectRoot, "src/ui"),
  plugins: [viteSingleFile(), emitAppHtml()],
  build: {
    outDir,
    emptyOutDir: false, // `scripts/build-server.mjs` writes dist/server.mjs first
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    modulePreload: false,
    reportCompressedSize: false,
    rollupOptions: {
      input: resolve(projectRoot, "src/ui/index.html"),
    },
  },
});
