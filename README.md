# Local Figma MCP Bridge

English | [日本語](./README.ja.md)

Unofficial local MCP bridge for reading the currently open Figma file through a Figma plugin.

Local Figma MCP Bridge is intentionally small, local-first, and read-only. It focuses on inspecting the current Figma selection and exporting that selection for local development workflows.

This project is intended for local development and experimentation. It is not affiliated with, endorsed by, or sponsored by Figma.

```text
MCP client
  -> local MCP server (stdio)
  -> WebSocket bridge (localhost:8787)
  -> Figma Plugin UI
  -> Figma Plugin main thread
  -> currently open Figma file
```

## What It Does

- Checks whether the Figma plugin is connected to the local MCP server.
- Reads basic information about the open Figma file and current page.
- Summarizes the currently selected nodes, including structure, size, position, colors, layout metadata, and child nodes.
- Exports the current selection as `SVG` or `PNG`.

## Positioning

This project intentionally keeps the bridge small and read-only.

Unlike broader Figma MCP bridges that support multi-file workflows and agent-driven editing, Local Figma MCP Bridge focuses on one local workflow: inspect the currently selected Figma nodes and export that selection as `SVG` or `PNG`. This makes the tool easier to understand, audit, and use safely when you only need design context for implementation or review.

### Non-Goals

- Editing Figma files from an MCP client.
- Creating, deleting, grouping, or moving Figma nodes.
- Managing multiple connected Figma files.
- Reading entire documents by default when only the current selection is needed.

## Privacy And Data Handling

This tool can access design data from the Figma file where the plugin is running.

Data that may be sent from Figma to the local MCP server includes:

- File metadata such as the root file name, page name, page id, and Figma file key.
- Selected node metadata such as node ids, names, dimensions, positions, colors, effects, layout properties, and child hierarchy.
- Exported selection contents as base64-encoded `SVG` or `PNG`, which may include images, text, icons, product UI, customer data, or other confidential design material.

By default, the Figma plugin sends this data to the local MCP server over WebSocket at `ws://localhost:8787`. The server returns the outputs listed above to the requesting MCP client as tool results over standard input/output (stdio). Both connections are local by default, and the plugin manifest does not allow production network access to external domains.

Depending on the client and its settings, it may retain tool results or include them in requests to a remote model provider. Before using confidential Figma files, verify which model provider the client uses and review the client's settings for sending and retaining tool results.

Before using this with non-public design files, make sure you have permission from the file owner or organization. Do not publish exported design assets, customer work, internal UI, or file-derived sample data without explicit authorization.

## Security Notes

- The bridge is designed for local development. Do not expose `FIGMA_BRIDGE_HOST` or port `8787` to a public network.
- Treat any MCP client connected to this bridge as able to request selected Figma node metadata and exports.
- This project does not provide write tools. It is intended for inspection and export of the current selection only.
- The MCP server rejects web `Origin` headers (allowing only an absent `Origin` or `Origin: null`, which the Figma plugin UI iframe sends) and refuses non-loopback `FIGMA_BRIDGE_HOST` values unless both `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` and a valid `FIGMA_BRIDGE_TOKEN` are configured. Because sandboxed iframes on arbitrary web pages (for example, `<iframe sandbox="allow-scripts">`) can also send `Origin: null`, Origin validation alone does not stop a page in a browser on the same machine from connecting to `ws://localhost:8787`, superseding the active plugin connection, and injecting spoofed responses when no token is set.
- WebSocket clients are unauthenticated unless `FIGMA_BRIDGE_TOKEN` is set on the MCP server and the matching token is entered in the Figma plugin UI's `Bridge token` field. Configuring `FIGMA_BRIDGE_TOKEN` is strongly recommended even on `localhost` when a web browser is used on the same machine, and you should run the bridge only on a trusted machine with the host bound to `localhost`.
- Do not commit real exported Figma assets, `.env` files, access tokens, logs, or generated scratch output.

## Prerequisites

- Node.js >= 22 (with npm)
- Figma Desktop (required to import local development plugins from a manifest)

## Setup

```bash
npm install
npm run build
```

## Load The Figma Plugin

1. Open Figma Desktop.
2. Choose `Plugins > Development > Import plugin from manifest...`.
3. Select `packages/figma-plugin/dist/manifest.json`.
4. Run `Local Figma MCP Bridge`.
5. The plugin UI will connect automatically once the local MCP server is running.

### Troubleshooting `Disconnected` Status

Stdio MCP clients (such as Codex or Claude Desktop) normally launch `packages/mcp-server/dist/index.js` automatically, which starts the WebSocket bridge on `localhost:8787`.

- If the plugin UI shows `Disconnected`, verify that your MCP client is running and configured with this server, then wait for the plugin to reconnect (or click `Reconnect`).
- Only start the server manually when running or testing it standalone without an MCP client:

```bash
npm run dev:mcp
```

> **Note:** Do not run `npm run dev:mcp` while an MCP client is already running this server. Both processes bind to port `8787` by default, which causes a port conflict (`EADDRINUSE`).

## MCP Client Configuration

Any MCP client that supports stdio servers can use this bridge. Add the built MCP server to your MCP client settings. Codex configuration is shown below as one example:

```json
{
  "mcpServers": {
    "local-figma": {
      "command": "node",
      "args": ["/absolute/path/to/packages/mcp-server/dist/index.js"],
      "env": {
        "FIGMA_BRIDGE_PORT": "8787"
      }
    }
  }
}
```

### Environment Variables And Port Configuration

Optional MCP server environment variables:

- `FIGMA_BRIDGE_HOST`: WebSocket host. Defaults to `localhost`. Non-loopback hosts (anything other than `127.0.0.1`, `::1`, or `localhost`) require both `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` and a valid `FIGMA_BRIDGE_TOKEN` before the server will start.
- `FIGMA_BRIDGE_PORT`: WebSocket port. Defaults to `8787`.
- `FIGMA_BRIDGE_TOKEN`: Shared token, optional on loopback and required for non-loopback. When set, WebSocket clients must authenticate with an initial `{"type":"auth","token":"<value>"}` message after connecting (enter the same token in the Figma plugin UI's `Bridge token` field, persisted locally via `figma.clientStorage`). Passing `?token=<value>` as a WebSocket query parameter is deprecated and kept temporarily for backward compatibility (logs a deprecation warning on `stderr`).
- `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK`: Set to `1` to opt into non-loopback binding. Restrict access with a firewall and use transport protection such as TLS.

> **Important:** The Figma plugin currently connects to hardcoded `ws://localhost:8787` in `packages/figma-plugin/src/ui.ts`, only permits `http://localhost:8787` and `ws://localhost:8787` in `packages/figma-plugin/src/manifest.json`, and restricts `connect-src` in `packages/figma-plugin/src/ui.html` to loopback hosts (`ws://localhost:*`, `ws://127.0.0.1:*`, `ws://[::1]:*`). Changing `FIGMA_BRIDGE_HOST` or `FIGMA_BRIDGE_PORT` on the MCP server alone will leave the plugin permanently `Disconnected`.

If you need to use a custom host or port:

1. Update `bridgeUrl` in `packages/figma-plugin/src/ui.ts` to `ws://<host>:<port>`.
2. Update `networkAccess.devAllowedDomains` in `packages/figma-plugin/src/manifest.json` to include `http://<host>:<port>` and `ws://<host>:<port>`.
3. If using a host other than `localhost`, `127.0.0.1`, or `[::1]`, also update the `connect-src` directive in the Content Security Policy `<meta>` tag in `packages/figma-plugin/src/ui.html` to allow your custom host (by default it only allows `ws://localhost:*`, `ws://127.0.0.1:*`, and `ws://[::1]:*`).
4. Rebuild the plugin with `npm run build:figma` (or `npm run build`).
5. Restart the plugin in Figma Desktop (or re-import `packages/figma-plugin/dist/manifest.json` if manifest network permissions changed).
6. Set matching `FIGMA_BRIDGE_HOST` and/or `FIGMA_BRIDGE_PORT` values in your MCP client configuration (or environment when running `npm run dev:mcp`).

## MCP Tools

- `figma_status`: Check whether the local Figma plugin bridge is connected and return the WebSocket URL, connection status, and last seen timestamp.
  - Parameters: none.
- `figma_file_info`: Get basic information about the open Figma file and current page.
  - Parameters: none.
- `figma_get_selection`: Return a JSON summary of the currently selected Figma nodes.
  - Parameters:
    - `depth` (optional, integer `0`–`5`, default: `2`): Maximum child node traversal depth.
- `figma_export_selection`: Export the current Figma selection as base64-encoded `SVG` or `PNG` (requires at least one selected node in Figma).
  - Parameters:
    - `format` (optional, `"SVG"` | `"PNG"`, default: `"SVG"`): Export image format.
    - `scale` (optional, number `0.1`–`4`, default: `1`): Export scale multiplier (applied to `PNG` exports).

## Figma Manifest Network Access

The plugin manifest uses:

```json
{
  "networkAccess": {
    "allowedDomains": ["none"],
    "devAllowedDomains": ["http://localhost:8787", "ws://localhost:8787"]
  }
}
```

This keeps production network access disabled while allowing the local development bridge. If you change this project to send data to remote services, update the manifest, documentation, privacy policy, and user consent flow accordingly.
