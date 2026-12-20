interface BridgeRequest {
  id: string;
  type: "command";
  command: string;
  payload?: unknown;
}

interface MainResponse {
  type: "mcp-result" | "mcp-error";
  requestId: string;
  payload?: unknown;
  error?: string;
}

type MainMessage =
  | MainResponse
  | {
      type: "bridge-token-loaded";
      token: string;
    }
  | {
      type: "bridge-token-persistence-result";
      requestId: number;
      success: boolean;
    };

type ServerMessage = BridgeRequest | { type: "auth_ok" };

type ConnectionState =
  "authenticating" | "auth-error" | "connected" | "disconnected" | "reconnecting" | "replaced";

const bridgeUrl = "ws://localhost:8787";
const WS_CLOSE_NORMAL = 1000;
const REPLACEMENT_REASON = "Replaced by a newer plugin connection";
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5000;
const STARTUP_TOKEN_TIMEOUT_MS = 150;
const AUTH_CONFIRM_FALLBACK_MS = 250;
const STABLE_CONNECTION_MS = 1000;

const CONNECTION_UI: Record<ConnectionState, { status: string; hint: string }> = {
  authenticating: {
    status: "Authenticating",
    hint: "Authenticating with the local MCP server...",
  },
  "auth-error": {
    status: "Authentication failed",
    hint: "Authentication failed. Check your bridge token and click Reconnect.",
  },
  connected: {
    status: "Connected",
    hint: "Connected to the local MCP server.",
  },
  disconnected: {
    status: "Disconnected",
    hint: "Waiting for the local MCP server.",
  },
  replaced: {
    status: "Disconnected",
    hint: "Another plugin window is connected. Click Reconnect to use this window instead.",
  },
  reconnecting: {
    status: "Reconnecting",
    hint: "Reconnecting to the local MCP server...",
  },
};

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required UI element: #${id}`);
  }
  return element;
}

function requireInputElement(id: string): HTMLInputElement {
  const element = requireElement(id);
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`Expected #${id} to be an input element`);
  }
  return element;
}

const statusEl = requireElement("status");
const dotEl = requireElement("dot");
const urlEl = requireElement("url");
const hintEl = requireElement("hint");
const tokenWarningEl = requireElement("token-warning");
const tokenInput = requireInputElement("token");
const toggleTokenButton = requireElement("toggle-token");
const reconnectButton = requireElement("reconnect");

let socket: WebSocket | undefined;
let connectionState: ConnectionState = "disconnected";
let reconnectTimer: number | undefined;
let initialConnectTimer: number | undefined;
let authConfirmTimer: number | undefined;
let backoffResetTimer: number | undefined;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
let currentToken = "";
let nextTokenStorageRequestId = 0;
let pendingTokenStorageRequestId: number | undefined;
let tokenNeedsPersistence = false;
let hasInitialConnectionStarted = false;
let shouldApplyStoredToken = true;
const pendingRequests = new Map<string, BridgeRequest>();

urlEl.textContent = bridgeUrl;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== "string") {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (error: unknown) {
    console.warn("Ignored malformed WebSocket message", error);
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }
  if (parsed.type === "auth_ok") {
    return { type: "auth_ok" };
  }
  if (parsed.type !== "command") {
    return null;
  }
  if (!isNonEmptyString(parsed.id) || !isNonEmptyString(parsed.command)) {
    console.warn("Ignored WebSocket command missing id or command");
    return null;
  }

  return {
    id: parsed.id,
    type: "command",
    command: parsed.command,
    payload: parsed.payload,
  };
}

function parseMainMessage(data: unknown): MainMessage | null {
  if (!isRecord(data)) {
    return null;
  }

  const pluginMessage = data.pluginMessage;
  if (!isRecord(pluginMessage)) {
    return null;
  }
  if (pluginMessage.type === "bridge-token-loaded") {
    return {
      type: "bridge-token-loaded",
      token: typeof pluginMessage.token === "string" ? pluginMessage.token : "",
    };
  }
  if (
    pluginMessage.type === "bridge-token-persistence-result" &&
    typeof pluginMessage.requestId === "number" &&
    typeof pluginMessage.success === "boolean"
  ) {
    return {
      type: "bridge-token-persistence-result",
      requestId: pluginMessage.requestId,
      success: pluginMessage.success,
    };
  }
  return parseMcpResponse(pluginMessage);
}

function parseMcpResponse(pluginMessage: Record<string, unknown>): MainResponse | null {
  if (pluginMessage.type !== "mcp-result" && pluginMessage.type !== "mcp-error") {
    return null;
  }
  if (!isNonEmptyString(pluginMessage.requestId)) {
    return null;
  }

  const response: MainResponse = {
    type: pluginMessage.type,
    requestId: pluginMessage.requestId,
    payload: pluginMessage.payload,
  };
  if (typeof pluginMessage.error === "string") {
    response.error = pluginMessage.error;
  }
  return response;
}

function setConnectionState(state: ConnectionState, hintOverride?: string): void {
  connectionState = state;
  const { status, hint } = CONNECTION_UI[state];
  statusEl.textContent = status;
  hintEl.textContent = hintOverride ?? hint;
  dotEl.classList.toggle("connected", state === "connected");
  dotEl.classList.toggle("reconnecting", state === "reconnecting" || state === "authenticating");
}

function formatAuthErrorHint(reason: string | undefined): string {
  const trimmed = (reason ?? "").trim();
  if (trimmed.length === 0) {
    return CONNECTION_UI["auth-error"].hint;
  }

  const detail = trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
  return `${detail} Check your bridge token and click Reconnect.`;
}

function scheduleReconnect(): void {
  setConnectionState("reconnecting");
  if (reconnectTimer !== undefined) {
    return;
  }

  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = undefined;
    connect("reconnecting");
  }, reconnectDelayMs);

  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
}

function clearReconnectTimer(): void {
  if (reconnectTimer === undefined) {
    return;
  }

  window.clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function clearAuthConfirmTimer(): void {
  if (authConfirmTimer === undefined) {
    return;
  }

  window.clearTimeout(authConfirmTimer);
  authConfirmTimer = undefined;
}

function clearBackoffResetTimer(): void {
  if (backoffResetTimer === undefined) {
    return;
  }

  window.clearTimeout(backoffResetTimer);
  backoffResetTimer = undefined;
}

function clearConnectionTimers(): void {
  clearAuthConfirmTimer();
  clearBackoffResetTimer();
}

function scheduleBackoffReset(targetSocket: WebSocket): void {
  clearBackoffResetTimer();
  if (reconnectDelayMs === INITIAL_RECONNECT_DELAY_MS) {
    return;
  }

  backoffResetTimer = window.setTimeout(() => {
    backoffResetTimer = undefined;
    if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
      return;
    }

    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  }, STABLE_CONNECTION_MS);
}

function scheduleAuthConfirmFallback(targetSocket: WebSocket): void {
  clearAuthConfirmTimer();
  // Unauthenticated servers do not send auth_ok, so fall back to connected if the socket stays open
  authConfirmTimer = window.setTimeout(() => {
    authConfirmTimer = undefined;
    if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
      return;
    }

    setConnectionState("connected");
    scheduleBackoffReset(targetSocket);
  }, AUTH_CONFIRM_FALLBACK_MS);
}

function confirmConnected(): void {
  clearConnectionTimers();
  reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  setConnectionState("connected");
}

function reconnectAfterSendFailure(failedSocket: WebSocket): void {
  if (socket !== failedSocket) {
    return;
  }

  // Detach before closing so stale events cannot change the retry state
  socket = undefined;
  clearConnectionTimers();
  pendingRequests.clear();

  try {
    failedSocket.close();
  } catch (error: unknown) {
    console.error("Failed to close WebSocket after send failure:", error);
  }

  scheduleReconnect();
}

function sendAuthMessage(targetSocket: WebSocket): boolean {
  if (currentToken.length === 0) {
    return true;
  }

  try {
    targetSocket.send(
      JSON.stringify({
        type: "auth",
        token: currentToken,
      }),
    );
    return true;
  } catch (error: unknown) {
    console.error("Failed to send WebSocket auth message:", error);
    reconnectAfterSendFailure(targetSocket);
    return false;
  }
}

function handleSocketMessage(data: unknown): void {
  const message = parseServerMessage(data);
  if (!message) {
    return;
  }

  confirmConnected();
  if (message.type === "auth_ok") {
    return;
  }

  pendingRequests.set(message.id, message);
  parent.postMessage(
    {
      pluginMessage: {
        type: "mcp-command",
        requestId: message.id,
        command: message.command,
        payload: message.payload,
      },
    },
    "*",
  );
}

function handleSocketOpen(currentSocket: WebSocket): void {
  if (socket !== currentSocket || !sendAuthMessage(currentSocket)) {
    return;
  }

  if (currentToken.length > 0) {
    setConnectionState("authenticating");
    scheduleAuthConfirmFallback(currentSocket);
    return;
  }

  setConnectionState("connected");
  scheduleBackoffReset(currentSocket);
}

function handleSocketClose(currentSocket: WebSocket, event: CloseEvent): void {
  if (socket !== currentSocket) {
    return;
  }

  socket = undefined;
  clearConnectionTimers();
  pendingRequests.clear();

  if (event.code === WS_CLOSE_NORMAL && event.reason === REPLACEMENT_REASON) {
    setConnectionState("replaced");
    return;
  }

  if (
    event.code === WS_CLOSE_POLICY_VIOLATION ||
    (event.code === WS_CLOSE_MESSAGE_TOO_BIG && connectionState === "authenticating")
  ) {
    clearReconnectTimer();
    setConnectionState("auth-error", formatAuthErrorHint(event.reason));
    return;
  }

  scheduleReconnect();
}

function handleSocketError(currentSocket: WebSocket): void {
  if (socket !== currentSocket) {
    return;
  }

  clearConnectionTimers();
  pendingRequests.clear();
  setConnectionState("disconnected");
}

function connect(initialState: ConnectionState = "disconnected"): void {
  clearReconnectTimer();
  clearConnectionTimers();
  pendingRequests.clear();
  setConnectionState(initialState);

  // Detach the previous socket reference before closing so stale handlers ignore it
  const previousSocket = socket;
  socket = undefined;
  previousSocket?.close();

  const currentSocket = new WebSocket(bridgeUrl);
  socket = currentSocket;

  currentSocket.addEventListener("open", () => {
    handleSocketOpen(currentSocket);
  });

  currentSocket.addEventListener("close", (event: CloseEvent) => {
    handleSocketClose(currentSocket, event);
  });

  currentSocket.addEventListener("error", () => {
    handleSocketError(currentSocket);
  });

  currentSocket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (socket !== currentSocket) {
      return;
    }

    handleSocketMessage(event.data);
  });
}

function markInitialConnectionStarted(): void {
  hasInitialConnectionStarted = true;
  if (initialConnectTimer !== undefined) {
    window.clearTimeout(initialConnectTimer);
    initialConnectTimer = undefined;
  }
}

function saveAndReconnect(rawToken: string): void {
  shouldApplyStoredToken = false;
  markInitialConnectionStarted();

  const nextToken = rawToken.trim();
  if (nextToken !== currentToken) {
    tokenNeedsPersistence = true;
    pendingTokenStorageRequestId = undefined;
  }
  currentToken = nextToken;
  tokenInput.value = nextToken;

  if (tokenNeedsPersistence && pendingTokenStorageRequestId === undefined) {
    pendingTokenStorageRequestId = ++nextTokenStorageRequestId;
    parent.postMessage(
      {
        pluginMessage: {
          type: "save-bridge-token",
          requestId: pendingTokenStorageRequestId,
          token: nextToken,
        },
      },
      "*",
    );
  }

  reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  connect("reconnecting");
}

function applyStoredToken(token: string): void {
  if (!shouldApplyStoredToken) {
    return;
  }

  shouldApplyStoredToken = false;
  markInitialConnectionStarted();
  currentToken = token.trim();
  tokenInput.value = currentToken;
  if (connectionState === "replaced") {
    return;
  }
  reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  connect();
}

function applyTokenPersistenceResult(requestId: number, success: boolean): void {
  if (requestId !== pendingTokenStorageRequestId) {
    return;
  }
  pendingTokenStorageRequestId = undefined;
  tokenNeedsPersistence = !success;
  const operation = currentToken ? "save" : "clear";
  tokenWarningEl.textContent = success
    ? ""
    : `Could not ${operation} the bridge token. Click Reconnect to retry.`;
}

function forwardMcpResponse(message: MainResponse): void {
  const request = pendingRequests.get(message.requestId);
  if (!request) {
    return;
  }

  pendingRequests.delete(message.requestId);

  const responseSocket = socket;
  if (responseSocket?.readyState !== WebSocket.OPEN) {
    return;
  }

  try {
    responseSocket.send(
      JSON.stringify({
        id: message.requestId,
        type: message.type === "mcp-error" ? "error" : "result",
        payload: message.payload,
        error: message.error,
      }),
    );
  } catch (error: unknown) {
    console.error("Failed to send WebSocket response:", error);
    reconnectAfterSendFailure(responseSocket);
  }
}

window.onmessage = (event: MessageEvent<unknown>) => {
  if (event.source !== parent) {
    return;
  }

  const message = parseMainMessage(event.data);
  if (!message) {
    return;
  }

  switch (message.type) {
    case "bridge-token-loaded":
      applyStoredToken(message.token);
      break;
    case "bridge-token-persistence-result":
      applyTokenPersistenceResult(message.requestId, message.success);
      break;
    case "mcp-result":
    case "mcp-error":
      forwardMcpResponse(message);
  }
};

toggleTokenButton.addEventListener("click", () => {
  const isHidden = tokenInput.type === "password";
  tokenInput.type = isHidden ? "text" : "password";
  toggleTokenButton.textContent = isHidden ? "Hide" : "Show";
  toggleTokenButton.setAttribute("aria-label", isHidden ? "Hide token" : "Show token");
  toggleTokenButton.setAttribute("aria-pressed", isHidden ? "true" : "false");
});

tokenInput.addEventListener("input", () => {
  shouldApplyStoredToken = false;
  if (tokenInput.value.trim() !== currentToken) {
    pendingTokenStorageRequestId = undefined;
  }
});

tokenInput.addEventListener("change", () => {
  saveAndReconnect(tokenInput.value);
});

tokenInput.addEventListener("keydown", (event: KeyboardEvent) => {
  if (event.key === "Enter") {
    event.preventDefault();
    saveAndReconnect(tokenInput.value);
  }
});

reconnectButton.addEventListener("click", () => {
  saveAndReconnect(tokenInput.value);
});

initialConnectTimer = window.setTimeout(() => {
  initialConnectTimer = undefined;
  if (!hasInitialConnectionStarted) {
    hasInitialConnectionStarted = true;
    connect();
  }
}, STARTUP_TOKEN_TIMEOUT_MS);

parent.postMessage({ pluginMessage: { type: "load-bridge-token" } }, "*");
