#!/usr/bin/env node
/**
 * Thin launcher so `npx context-tally` starts the same stdio MCP server the
 * plugin runs as `node dist/server.mjs` (and `npx context-tally mini` / `--mini`
 * opens the standalone floating mini window). Arguments such as `--data-dir=`
 * are forwarded unchanged through `process.argv`.
 */
import "../dist/server.mjs";
