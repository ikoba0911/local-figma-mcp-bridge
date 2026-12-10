# Privacy Notice

The Figma plugin connects to a local WebSocket bridge at `ws://localhost:8787`. When an MCP client calls a tool, the plugin may send the following data to the local MCP server:

- Figma file metadata, including root name, current page name, page id, selection count, and file key.
- Selected node metadata, including node ids, names, types, visibility, lock state, dimensions, positions, fills, strokes, effects, layout metadata, and child hierarchy.
- Exported selected nodes as base64-encoded `SVG` or `PNG`.

The local MCP server returns these outputs to the requesting MCP client as tool results over standard input/output (stdio). By default, both the plugin-to-server WebSocket connection and the server-to-client stdio connection are local.

Depending on the client and its settings, it may retain tool results or include them in requests to a remote model provider. Before using confidential Figma files, verify which model provider the client uses and review the client's settings for sending and retaining tool results.

This data may include personal data, confidential product information, customer content, or third-party intellectual property depending on the Figma file you use.

The bridge is read-only and selection-focused by design. It does not include MCP tools for editing Figma files, creating nodes, deleting nodes, or changing layer properties.

Use this tool only with files you are authorized to inspect or export. If you modify this project to send data to any remote service, provide your own privacy policy, obtain any required permissions and consents, and update the Figma plugin manifest network access settings.
