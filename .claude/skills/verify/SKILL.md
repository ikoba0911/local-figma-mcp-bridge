---
name: verify
description: Build and live-verify the local Figma MCP bridge on an ephemeral loopback port without touching port 8787 or an active Figma Desktop session.
---

Verify changes against the built MCP server and WebSocket bridge using an isolated ephemeral port.

## Steps

1. Build both packages:

   ```sh
   npm run build
   ```

2. Run the ephemeral-port live smoke check:

   ```sh
   node "${CLAUDE_SKILL_DIR}/scripts/smoke.mjs"
   ```

   This launches `packages/mcp-server/dist/index.js` on `127.0.0.1` with a dynamically allocated port and an in-memory random `FIGMA_BRIDGE_TOKEN`, checks MCP stdio `initialize`, `tools/list`, `figma_status` before and after an authenticated WebSocket client connects, and a `figma_file_info` round-trip, then closes the socket and terminates the server.

3. Check that tracked build artifacts match the build and run the test suite:

   ```sh
   git status --porcelain --untracked-files=all -- 'packages/*/dist/*'
   npm test
   ```

   If `packages/*/dist/*` changed because source files were edited, include the regenerated build outputs in your commit.

## Rules

- Never run `npm run dev:mcp` on default port `8787` during automated verification, as it can collide with an active MCP client or Figma Desktop session.
- Do not touch a running Figma Desktop session; interactive plugin UI changes require manual verification by importing `packages/figma-plugin/dist/manifest.json` in Figma Desktop.
- Never print, log, or write `FIGMA_BRIDGE_TOKEN` values to files.
