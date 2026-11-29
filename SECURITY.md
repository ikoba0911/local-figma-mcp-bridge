# Security Policy

This project is an unofficial local development bridge between Figma and MCP clients.

## Supported Use

Run the bridge only on a trusted local machine. By default, the MCP server listens on `localhost:8787` and enforces the following server-side guards:

- **Loopback-only binding by default**: `FIGMA_BRIDGE_HOST` is restricted to `127.0.0.1`, `::1`, or `localhost`. Non-loopback hosts are refused unless `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` is explicitly set.
- **Origin validation (CSWSH protection)**: WebSocket connections with a web `Origin` header (such as `http://`, `https://`, or `chrome-extension://`) are rejected. Only connections with no `Origin` header or `Origin: null` (sent by the Figma plugin UI iframe) are accepted.
- **Optional shared token**: Setting `FIGMA_BRIDGE_TOKEN` requires clients to present a matching `?token=<value>` query parameter (validated in constant time via `crypto.timingSafeEqual`). Enter the matching token in the Figma plugin UI's `Bridge token` field (persisted in `figma.clientStorage`). When unset, local connections remain unauthenticated.

Do not expose the bridge port to a public or shared network unless you set `FIGMA_BRIDGE_TOKEN`, restrict access with a firewall, and use transport protections such as TLS.

## Sensitive Data

The bridge can transfer selected Figma node metadata and exported `SVG` or `PNG` data. Those exports may contain confidential product designs, customer content, images, text, icons, or other proprietary material.

Do not commit real Figma exports, customer assets, screenshots, logs, `.env` files, credentials, or generated scratch output.

## Reporting Issues

If you find a vulnerability, please [report it privately through GitHub](https://github.com/ikoba0911/local-figma-mcp-bridge/security/advisories/new) instead of opening a public issue with exploit details.
