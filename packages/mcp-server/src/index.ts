import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";

interface BridgeRequest {
  id: string;
  type: "command";
  command: string;
  payload?: unknown;
}

interface PendingRequest {
  socket: WebSocket;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

const DEFAULT_BRIDGE_PORT = 8787;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const COMMAND_TIMEOUT_MS = 20_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const MIN_HEARTBEAT_INTERVAL_MS = 1;
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const MIN_AUTH_TIMEOUT_MS = 1;
// 16 MiB allows large base64-encoded SVG/PNG exports while bounding memory usage.
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
// 4 KiB is ample for an initial auth message while bounding pre-auth memory and CPU.
const MAX_PRE_AUTH_MESSAGE_BYTES = 4 * 1024;
// Cap concurrent sockets waiting for initial auth to prevent idle connection exhaustion.
const MAX_PENDING_UNAUTH_CONNECTIONS = 4;
const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
const WS_CLOSE_TRY_AGAIN_LATER = 1013;
const REJECTED_SOCKET_CLOSE_TIMEOUT_MS = 500;
const DEFAULT_BRIDGE_HOST = "localhost";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const TOKEN_QUERY_PARAM = "token";

function logError(message: string): void {
  console.error(`[local-figma-mcp-bridge] ${message}`);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getRawDataByteLength(raw: RawData): number {
  if (Array.isArray(raw)) {
    let total = 0;
    for (const chunk of raw) {
      total += chunk.byteLength;
    }
    return total;
  }
  return raw.byteLength;
}

function rawDataToString(raw: RawData): string {
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString("utf8");
  }
  return raw.toString("utf8");
}

function parseBridgePort(rawPort: string | undefined): number {
  if (rawPort === undefined) {
    return DEFAULT_BRIDGE_PORT;
  }

  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid FIGMA_BRIDGE_PORT "${rawPort}": expected an integer between ${String(MIN_PORT)} and ${String(MAX_PORT)}.`,
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_PORT || parsed > MAX_PORT) {
    throw new Error(
      `Invalid FIGMA_BRIDGE_PORT "${rawPort}": expected an integer between ${String(MIN_PORT)} and ${String(MAX_PORT)}.`,
    );
  }

  return parsed;
}

let port: number;
try {
  port = parseBridgePort(process.env.FIGMA_BRIDGE_PORT);
} catch (error) {
  logError(formatError(error));
  process.exit(1);
}

function parsePositiveIntEnv(
  rawValue: string | undefined,
  envName: string,
  defaultValue: number,
  minValue: number,
): number {
  if (rawValue === undefined) {
    return defaultValue;
  }

  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${envName} "${rawValue}": expected a positive integer in milliseconds.`,
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < minValue) {
    throw new Error(
      `Invalid ${envName} "${rawValue}": expected a positive integer in milliseconds.`,
    );
  }

  return parsed;
}

let heartbeatIntervalMs: number;
let authTimeoutMs: number;
try {
  heartbeatIntervalMs = parsePositiveIntEnv(
    process.env.FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS,
    "FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS",
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    MIN_HEARTBEAT_INTERVAL_MS,
  );
  authTimeoutMs = parsePositiveIntEnv(
    process.env.FIGMA_BRIDGE_AUTH_TIMEOUT_MS,
    "FIGMA_BRIDGE_AUTH_TIMEOUT_MS",
    DEFAULT_AUTH_TIMEOUT_MS,
    MIN_AUTH_TIMEOUT_MS,
  );
} catch (error) {
  logError(formatError(error));
  process.exit(1);
}

function normalizeBridgeHost(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isLoopbackHost(hostName: string): boolean {
  return LOOPBACK_HOSTS.has(hostName.toLowerCase());
}

function formatWebSocketUrl(bridgeHost: string, bridgePort: number): string {
  const urlHost =
    bridgeHost.includes(":") && !bridgeHost.startsWith("[") ? `[${bridgeHost}]` : bridgeHost;
  return `ws://${urlHost}:${String(bridgePort)}`;
}

function resolveBridgeHost(rawHost: string | undefined, allowNonLoopback: boolean): string {
  if (rawHost === undefined) {
    return DEFAULT_BRIDGE_HOST;
  }

  const resolved = normalizeBridgeHost(rawHost);
  if (resolved.length === 0) {
    throw new Error("FIGMA_BRIDGE_HOST is set but empty. Unset it or provide a non-empty host.");
  }

  if (isLoopbackHost(resolved)) {
    return resolved;
  }

  if (!allowNonLoopback) {
    throw new Error(
      `Refusing to bind the WebSocket bridge to non-loopback host "${resolved}". ` +
        "The bridge exposes the open Figma file to anything that can reach the port. " +
        "Use 127.0.0.1, ::1, or localhost, or set FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1 to opt in explicitly.",
    );
  }

  logError(
    `WARNING: FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1 is set and the bridge will listen on "${resolved}". ` +
      "Other machines on the network may be able to read your Figma data. " +
      "Set FIGMA_BRIDGE_TOKEN and restrict access with a firewall.",
  );
  return resolved;
}

function resolveBridgeToken(rawToken: string | undefined): string | undefined {
  if (rawToken === undefined) {
    return undefined;
  }

  if (rawToken.length === 0) {
    throw new Error("FIGMA_BRIDGE_TOKEN is set but empty. Unset it or provide a non-empty token.");
  }

  if (rawToken.trim() !== rawToken) {
    throw new Error(
      "FIGMA_BRIDGE_TOKEN must contain a non-whitespace character and have no leading or trailing whitespace.",
    );
  }

  const authMessage = JSON.stringify({ type: "auth", token: rawToken });
  if (Buffer.byteLength(authMessage, "utf8") > MAX_PRE_AUTH_MESSAGE_BYTES) {
    throw new Error(
      `FIGMA_BRIDGE_TOKEN produces an auth message larger than ${String(MAX_PRE_AUTH_MESSAGE_BYTES)} bytes. Use a shorter token.`,
    );
  }

  return rawToken;
}

let host: string;
let bridgeToken: string | undefined;
try {
  host = resolveBridgeHost(
    process.env.FIGMA_BRIDGE_HOST,
    process.env.FIGMA_BRIDGE_ALLOW_NON_LOOPBACK === "1",
  );
  bridgeToken = resolveBridgeToken(process.env.FIGMA_BRIDGE_TOKEN);
} catch (error) {
  logError(formatError(error));
  process.exit(1);
}
const pending = new Map<string, PendingRequest>();
const heartbeatTimers = new Map<WebSocket, NodeJS.Timeout>();
const authenticatedRequests = new WeakSet<IncomingMessage>();
const pendingAuthSockets = new Set<WebSocket>();

let pluginSocket: WebSocket | undefined;
let lastPluginSeenAt: string | undefined;
let shutdownPromise: Promise<void> | undefined;

function stopHeartbeat(socket: WebSocket): void {
  const timer = heartbeatTimers.get(socket);
  if (timer !== undefined) {
    clearInterval(timer);
    heartbeatTimers.delete(socket);
  }
}

function terminatePluginSocket(socket: WebSocket, reason: string): void {
  stopHeartbeat(socket);
  if (pluginSocket === socket) {
    pluginSocket = undefined;
  }
  rejectPendingRequests(reason, socket);
  if (socket.readyState !== WebSocket.CLOSED) {
    socket.terminate();
  }
}

function rejectPendingRequests(reason: string, targetSocket?: WebSocket): void {
  for (const [id, entry] of Array.from(pending.entries())) {
    if (targetSocket !== undefined && entry.socket !== targetSocket) {
      continue;
    }

    clearTimeout(entry.timeout);
    pending.delete(id);
    entry.reject(new Error(reason));
  }
}

function closeSupersededSocket(socket: WebSocket): void {
  try {
    if (socket.readyState === WebSocket.OPEN) {
      socket.close(WS_CLOSE_NORMAL, "Replaced by a newer plugin connection");
    } else if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  } catch (error) {
    logError(`Failed to close superseded plugin socket cleanly: ${formatError(error)}`);
    socket.terminate();
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isTokenMatch(provided: string, expectedToken: string): boolean {
  // Hashing first gives equal-length buffers, which timingSafeEqual requires.
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function getQueryToken(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "/", "http://localhost").searchParams.get(TOKEN_QUERY_PARAM);
  } catch {
    return null;
  }
}

// Browsers always send an Origin header on WebSocket handshakes, so any web origin is a
// cross-site connection attempt. The Figma plugin UI iframe sends no Origin or "null".
function isOriginAllowed(origin: string | undefined): boolean {
  return origin === undefined || origin === "null";
}

function verifyClient(
  info: { origin: string; req: IncomingMessage },
  callback: (accepted: boolean, code?: number, message?: string) => void,
): void {
  const originHeader = info.req.headers.origin;
  if (!isOriginAllowed(originHeader)) {
    logError(`Rejected WebSocket connection with disallowed Origin "${String(originHeader)}".`);
    callback(false, 403, "Forbidden origin");
    return;
  }

  if (bridgeToken === undefined) {
    callback(true);
    return;
  }

  const queryToken = getQueryToken(info.req);
  if (queryToken === null) {
    if (pendingAuthSockets.size >= MAX_PENDING_UNAUTH_CONNECTIONS) {
      logError(
        `Rejected WebSocket connection: pending authentication limit (${String(MAX_PENDING_UNAUTH_CONNECTIONS)}) reached.`,
      );
      callback(false, 429, "Too Many Requests");
      return;
    }
    callback(true);
    return;
  }

  if (!isTokenMatch(queryToken, bridgeToken)) {
    logError("Rejected WebSocket connection with an invalid ?token= query parameter.");
    callback(false, 401, "Unauthorized");
    return;
  }

  authenticatedRequests.add(info.req);
  callback(true);
}

const wss = new WebSocketServer({
  host,
  port,
  maxPayload: MAX_WS_PAYLOAD_BYTES,
  verifyClient,
});

function closeRejectedSocket(
  socket: WebSocket,
  reason: string,
  code = WS_CLOSE_POLICY_VIOLATION,
): void {
  try {
    if (socket.readyState === WebSocket.OPEN) {
      const timer = setTimeout(() => {
        socket.terminate();
      }, REJECTED_SOCKET_CLOSE_TIMEOUT_MS);
      timer.unref();
      socket.once("close", () => {
        clearTimeout(timer);
      });
      socket.close(code, reason);
    } else if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  } catch (error) {
    logError(`Failed to close rejected WebSocket cleanly: ${formatError(error)}`);
    socket.terminate();
  }
}

function sendAuthOk(socket: WebSocket): void {
  if (socket.readyState !== WebSocket.OPEN) {
    return;
  }

  try {
    socket.send(JSON.stringify({ type: "auth_ok" }), (error) => {
      if (error) {
        logError(`Failed to send auth_ok to plugin: ${formatError(error)}`);
      }
    });
  } catch (error) {
    logError(`Failed to send auth_ok to plugin: ${formatError(error)}`);
  }
}

function startHeartbeat(
  socket: WebSocket,
  getIsAlive: () => boolean,
  resetIsAlive: () => void,
): void {
  const heartbeatTimer = setInterval(() => {
    if (shutdownPromise || pluginSocket !== socket || socket.readyState !== WebSocket.OPEN) {
      stopHeartbeat(socket);
      return;
    }

    if (!getIsAlive()) {
      logError("Plugin WebSocket heartbeat timed out; terminating stale connection.");
      terminatePluginSocket(socket, "Figma plugin WebSocket heartbeat timed out.");
      return;
    }

    resetIsAlive();
    try {
      socket.ping();
    } catch (error) {
      const message = formatError(error);
      logError(`Failed to send WebSocket ping to plugin: ${message}`);
      terminatePluginSocket(socket, `Figma plugin WebSocket ping failed: ${message}`);
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();
  heartbeatTimers.set(socket, heartbeatTimer);
}

function activatePluginSocket(
  socket: WebSocket,
  getIsAlive: () => boolean,
  resetIsAlive: () => void,
): void {
  const previousSocket = pluginSocket;
  pluginSocket = socket;
  lastPluginSeenAt = new Date().toISOString();

  if (previousSocket && previousSocket !== socket) {
    stopHeartbeat(previousSocket);
    rejectPendingRequests(
      "Figma plugin connection was replaced by a new connection.",
      previousSocket,
    );
    closeSupersededSocket(previousSocket);
  }

  startHeartbeat(socket, getIsAlive, resetIsAlive);
}

function parsePreAuthMessage(
  socket: WebSocket,
  raw: RawData,
  isBinary: boolean,
): { type?: unknown; token?: unknown } | undefined {
  const byteLength = getRawDataByteLength(raw);
  if (byteLength > MAX_PRE_AUTH_MESSAGE_BYTES) {
    logError(
      `Rejected WebSocket connection: pre-auth frame size ${String(byteLength)} bytes exceeds ${String(MAX_PRE_AUTH_MESSAGE_BYTES)} byte limit.`,
    );
    closeRejectedSocket(socket, "Auth message too large", WS_CLOSE_MESSAGE_TOO_BIG);
    return undefined;
  }

  if (isBinary) {
    logError("Rejected WebSocket connection: expected JSON auth message.");
    closeRejectedSocket(socket, "Authentication required");
    return undefined;
  }

  let parsedAuth: unknown;
  try {
    parsedAuth = JSON.parse(rawDataToString(raw));
  } catch {
    logError("Rejected WebSocket connection: malformed JSON auth message.");
    closeRejectedSocket(socket, "Malformed auth message");
    return undefined;
  }

  if (!parsedAuth || typeof parsedAuth !== "object") {
    logError("Rejected WebSocket connection: invalid auth message payload.");
    closeRejectedSocket(socket, "Invalid auth message");
    return undefined;
  }

  return parsedAuth;
}

function authenticateSocketMessage(socket: WebSocket, raw: RawData, isBinary: boolean): boolean {
  const authMessage = parsePreAuthMessage(socket, raw, isBinary);
  if (!authMessage) {
    return false;
  }

  if (authMessage.type !== "auth") {
    logError("Rejected WebSocket connection: expected initial auth message.");
    closeRejectedSocket(socket, "Authentication required");
    return false;
  }

  if (
    typeof authMessage.token !== "string" ||
    bridgeToken === undefined ||
    !isTokenMatch(authMessage.token, bridgeToken)
  ) {
    logError("Rejected WebSocket connection with an invalid auth token.");
    closeRejectedSocket(socket, "Invalid auth token");
    return false;
  }

  return true;
}

function parseJsonObject(raw: RawData): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawDataToString(raw));
  } catch {
    return undefined;
  }

  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }

  return parsed as Record<string, unknown>;
}

function pluginResponseError(error: unknown): Error {
  const message =
    typeof error === "string" && error.length > 0 ? error : "Figma plugin returned an error.";
  return new Error(message);
}

function handleAuthenticatedMessage(
  socket: WebSocket,
  raw: RawData,
  isBinary: boolean,
  onActivity: () => void,
): void {
  if (isBinary) {
    return;
  }

  const response = parseJsonObject(raw);
  if (!response) {
    return;
  }

  onActivity();
  if (pluginSocket === socket) {
    lastPluginSeenAt = new Date().toISOString();
  }

  if (
    (response.type !== "result" && response.type !== "error") ||
    typeof response.id !== "string"
  ) {
    return;
  }

  const entry = pending.get(response.id);
  if (entry?.socket !== socket) {
    return;
  }

  clearTimeout(entry.timeout);
  pending.delete(response.id);

  if (response.type === "error") {
    entry.reject(pluginResponseError(response.error));
  } else {
    entry.resolve(response.payload);
  }
}

function startAuthTimeout(
  socket: WebSocket,
  isSettled: () => boolean,
  markSettled: () => void,
): NodeJS.Timeout {
  const timer = setTimeout(() => {
    if (isSettled() || shutdownPromise) {
      return;
    }
    markSettled();
    logError("Rejected WebSocket connection: authentication timed out.");
    closeRejectedSocket(socket, "Authentication timed out");
  }, authTimeoutMs);
  timer.unref();
  return timer;
}

function handleSocketClose(socket: WebSocket, code: number, reason: Buffer): void {
  stopHeartbeat(socket);
  if (pluginSocket === socket) {
    pluginSocket = undefined;
  }

  const closeReason = reason.length > 0 ? ` (${reason.toString()})` : "";
  rejectPendingRequests(
    `Figma plugin disconnected before responding (code ${String(code)}${closeReason}).`,
    socket,
  );
}

function isRequestPreAuthenticated(request: IncomingMessage): boolean {
  const preAuthenticated = bridgeToken === undefined || authenticatedRequests.has(request);
  if (bridgeToken !== undefined && preAuthenticated) {
    logError(
      'DEPRECATION WARNING: Authenticating via ?token= query parameter is deprecated and will be removed in a future release. Send an initial {"type":"auth","token":"..."} WebSocket message instead.',
    );
  }
  return preAuthenticated;
}

interface ConnectionSession {
  socket: WebSocket;
  isAuthenticated: boolean;
  authSettled: boolean;
  isAlive: boolean;
  authTimer: NodeJS.Timeout | undefined;
}

function clearSessionAuthTimer(session: ConnectionSession): void {
  if (session.authTimer !== undefined) {
    clearTimeout(session.authTimer);
    session.authTimer = undefined;
  }
}

function settleSessionAuth(session: ConnectionSession): void {
  session.authSettled = true;
  clearSessionAuthTimer(session);
  pendingAuthSockets.delete(session.socket);
}

function beginPendingAuth(session: ConnectionSession): void {
  pendingAuthSockets.add(session.socket);
  session.authTimer = startAuthTimeout(
    session.socket,
    () => session.authSettled,
    () => {
      settleSessionAuth(session);
    },
  );
}

function activateSessionSocket(session: ConnectionSession): void {
  activatePluginSocket(
    session.socket,
    () => session.isAlive,
    () => {
      session.isAlive = false;
    },
  );
}

function handleSessionMessage(session: ConnectionSession, raw: RawData, isBinary: boolean): void {
  if (session.isAuthenticated) {
    handleAuthenticatedMessage(session.socket, raw, isBinary, () => {
      session.isAlive = true;
    });
    return;
  }
  if (session.authSettled) {
    return;
  }
  settleSessionAuth(session);
  if (!authenticateSocketMessage(session.socket, raw, isBinary)) {
    return;
  }
  if (shutdownPromise) {
    session.socket.terminate();
    return;
  }
  session.isAuthenticated = true;
  activateSessionSocket(session);
  sendAuthOk(session.socket);
}

function handlePluginConnection(socket: WebSocket, request: IncomingMessage): void {
  socket.on("error", (error) => {
    const message = formatError(error);
    logError(`Plugin WebSocket error: ${message}`);
    terminatePluginSocket(socket, `Figma plugin WebSocket error: ${message}`);
  });

  if (shutdownPromise) {
    socket.terminate();
    return;
  }

  const preAuthenticated = isRequestPreAuthenticated(request);
  if (!preAuthenticated && pendingAuthSockets.size >= MAX_PENDING_UNAUTH_CONNECTIONS) {
    logError(
      `Rejected WebSocket connection: pending authentication limit (${String(MAX_PENDING_UNAUTH_CONNECTIONS)}) reached.`,
    );
    closeRejectedSocket(socket, "Too many pending auth connections", WS_CLOSE_TRY_AGAIN_LATER);
    return;
  }

  const session: ConnectionSession = {
    socket,
    isAuthenticated: preAuthenticated,
    authSettled: preAuthenticated,
    isAlive: true,
    authTimer: undefined,
  };

  if (session.isAuthenticated) {
    activateSessionSocket(session);
  } else {
    beginPendingAuth(session);
  }

  socket.on("pong", () => {
    session.isAlive = true;
    if (session.isAuthenticated && pluginSocket === socket) {
      lastPluginSeenAt = new Date().toISOString();
    }
  });
  socket.on("message", (raw, isBinary) => {
    handleSessionMessage(session, raw, isBinary);
  });
  socket.on("close", (code, reason) => {
    settleSessionAuth(session);
    handleSocketClose(socket, code, reason);
  });
}

wss.on("connection", handlePluginConnection);

function isPluginConnected(): boolean {
  return pluginSocket?.readyState === WebSocket.OPEN;
}

function sendToPlugin(command: string, payload?: unknown): Promise<unknown> {
  const activeSocket = pluginSocket;
  if (activeSocket?.readyState !== WebSocket.OPEN) {
    return Promise.reject(
      new Error("Figma plugin is not connected. Run the Local Figma MCP Bridge plugin in Figma."),
    );
  }

  const id = randomUUID();
  const request: BridgeRequest = { id, type: "command", command, payload };
  const serialized = JSON.stringify(request);

  return new Promise<unknown>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for Figma plugin command: ${command}`));
    }, COMMAND_TIMEOUT_MS);

    pending.set(id, { socket: activeSocket, resolve, reject, timeout });

    const failSend = (error: unknown): void => {
      const entry = pending.get(id);
      if (!entry) {
        return;
      }

      clearTimeout(entry.timeout);
      pending.delete(id);
      entry.reject(
        new Error(`Failed to send Figma plugin command "${command}": ${formatError(error)}`),
      );
    };

    try {
      activeSocket.send(serialized, (error) => {
        if (error) {
          failSend(error);
        }
      });
    } catch (error) {
      failSend(error);
    }
  });
}

function asText(value: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2) || "null",
      },
    ],
  };
}

const server = new McpServer({
  name: "local-figma-mcp-bridge",
  version: "0.1.0",
});

server.registerTool(
  "figma_status",
  {
    title: "Figma bridge status",
    description: "Check whether the local Figma plugin bridge is connected.",
    inputSchema: {},
  },
  () =>
    Promise.resolve(
      asText({
        websocket: formatWebSocketUrl(host, port),
        connected: isPluginConnected(),
        lastPluginSeenAt,
      }),
    ),
);

server.registerTool(
  "figma_file_info",
  {
    title: "Figma file info",
    description: "Get basic information about the open Figma file and current page.",
    inputSchema: {},
  },
  async () => asText(await sendToPlugin("fileInfo")),
);

server.registerTool(
  "figma_get_selection",
  {
    title: "Get Figma selection",
    description: "Return a JSON summary of the currently selected Figma nodes.",
    inputSchema: {
      depth: z.number().int().min(0).max(5).default(2),
    },
  },
  async ({ depth }) => asText(await sendToPlugin("getSelection", { depth })),
);

server.registerTool(
  "figma_export_selection",
  {
    title: "Export Figma selection",
    description: "Export the current Figma selection as SVG or PNG. Result is base64 encoded.",
    inputSchema: {
      format: z.enum(["SVG", "PNG"]).default("SVG"),
      scale: z.number().min(0.1).max(4).default(1),
    },
  },
  async ({ format, scale }) => asText(await sendToPlugin("exportSelection", { format, scale })),
);

const transport = new StdioServerTransport();

function shutdown(reason: string): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    process.off("SIGINT", handleSigint);
    process.off("SIGTERM", handleSigterm);
    process.stdin.off("end", handleStdinClose);
    process.stdin.off("close", handleStdinClose);

    try {
      await server.close();
    } catch (error) {
      logError(`Error closing MCP server: ${formatError(error)}`);
    }

    rejectPendingRequests(`MCP server shutting down (${reason}).`);

    for (const socket of Array.from(heartbeatTimers.keys())) {
      stopHeartbeat(socket);
    }
    pendingAuthSockets.clear();

    const activeSocket = pluginSocket;
    pluginSocket = undefined;

    for (const client of wss.clients) {
      client.terminate();
    }
    if (activeSocket && activeSocket.readyState !== WebSocket.CLOSED) {
      activeSocket.terminate();
    }

    await new Promise<void>((resolve) => {
      try {
        wss.close(() => {
          resolve();
        });
      } catch (error) {
        logError(`Error closing WebSocket server: ${formatError(error)}`);
        resolve();
      }
    });
  })();

  return shutdownPromise;
}

const handleSigint = (): void => {
  void shutdown("SIGINT");
};
const handleSigterm = (): void => {
  void shutdown("SIGTERM");
};
const handleStdinClose = (): void => {
  void shutdown("stdio closed");
};

transport.onclose = () => {
  void shutdown("stdio transport closed");
};
transport.onerror = (error) => {
  logError(`MCP stdio transport error: ${formatError(error)}`);
};

process.once("SIGINT", handleSigint);
process.once("SIGTERM", handleSigterm);
process.stdin.once("end", handleStdinClose);
process.stdin.once("close", handleStdinClose);

try {
  await once(wss, "listening");
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  const hint = code === "EADDRINUSE" ? " Set FIGMA_BRIDGE_PORT to an available port." : "";
  logError(
    `Failed to start WebSocket bridge on ${host}:${String(port)}: ${formatError(error)}.${hint}`,
  );
  await shutdown("startup failure");
  process.exit(1);
}

wss.on("error", (error) => {
  logError(`WebSocket server error on ${host}:${String(port)}: ${formatError(error)}`);
});

try {
  await server.connect(transport);
} catch (error) {
  logError(`Failed to start MCP server: ${formatError(error)}`);
  await shutdown("startup failure");
  process.exit(1);
}
