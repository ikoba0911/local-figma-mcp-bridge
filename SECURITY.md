# Security Policy

This project is an unofficial local development bridge between Figma and MCP clients.

## Supported Use

Run the bridge only on a trusted local machine. By default, the MCP server listens on `localhost:8787` and enforces the following server-side guards:

- **Loopback-only binding by default**: `FIGMA_BRIDGE_HOST` is restricted to `127.0.0.1`, `::1`, or `localhost`. Non-loopback hosts are refused unless `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` is explicitly set and `FIGMA_BRIDGE_TOKEN` is valid. Validation runs before the listener is created.
- **Origin validation (partial CSWSH protection)**: WebSocket connections with a web `Origin` header (such as `http://`, `https://`, or `chrome-extension://`) are rejected. Only connections with no `Origin` header or `Origin: null` (sent by the Figma plugin UI iframe) are accepted. However, arbitrary web pages in a browser on the same machine can also produce `Origin: null` from a sandboxed iframe (for example, `<iframe sandbox="allow-scripts">`). When `FIGMA_BRIDGE_TOKEN` is unset, Origin validation alone does not stop such a page from connecting to `ws://localhost:8787`, superseding the active plugin connection, and injecting spoofed responses into MCP tool results.
- **Shared token (required for non-loopback)**: Setting `FIGMA_BRIDGE_TOKEN` requires clients to authenticate with an initial `{"type":"auth","token":"<value>"}` WebSocket message after connecting (validated in constant time via `crypto.timingSafeEqual`, with a short auth timeout before closing unauthenticated sockets and without superseding an active authenticated connection). Enter the matching token in the Figma plugin UI's `Bridge token` field (persisted in `figma.clientStorage`). Passing `?token=<value>` as a query parameter is deprecated and kept temporarily for backward compatibility (emitting a deprecation warning on `stderr`). When unset, loopback connections remain unauthenticated, so configuring `FIGMA_BRIDGE_TOKEN` is strongly recommended even on `localhost` when a web browser is used on the same machine.

Do not expose the bridge port to a public or shared network unless you set `FIGMA_BRIDGE_TOKEN`, restrict access with a firewall, and use transport protections such as TLS.

## Sensitive Data

The bridge can transfer selected Figma node metadata and exported `SVG` or `PNG` data. Those exports may contain confidential product designs, customer content, images, text, icons, or other proprietary material.

Do not commit real Figma exports, customer assets, screenshots, logs, `.env` files, credentials, or generated scratch output.

## Reporting Issues

If you find a vulnerability, please [report it privately through GitHub](https://github.com/ikoba0911/local-figma-mcp-bridge/security/advisories/new) instead of opening a public issue with exploit details.
