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
    };

type ConnectionState = "connected" | "disconnected" | "reconnecting";

const bridgeUrl = "ws://localhost:8787";
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5000;
const STARTUP_TOKEN_TIMEOUT_MS = 150;

const CONNECTION_UI: Record<ConnectionState, { status: string; hint: string }> = {
  connected: {
    status: "Connected",
    hint: "Connected to the local MCP server.",
  },
  disconnected: {
    status: "Disconnected",
    hint: "Waiting for the local MCP server.",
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
const tokenInput = requireInputElement("token");
const toggleTokenButton = requireElement("toggle-token");
const reconnectButton = requireElement("reconnect");

let socket: WebSocket | undefined;
let reconnectTimer: number | undefined;
let initialConnectTimer: number | undefined;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
let currentToken = "";
let hasInitialConnectionStarted = false;
const pendingRequests = new Map<string, BridgeRequest>();

urlEl.textContent = bridgeUrl;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseBridgeRequest(data: unknown): BridgeRequest | null {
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

  if (!isRecord(parsed) || parsed.type === "auth_ok" || parsed.type !== "command") {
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

function setConnectionState(state: ConnectionState): void {
  const { status, hint } = CONNECTION_UI[state];
  statusEl.textContent = status;
  hintEl.textContent = hint;
  dotEl.classList.toggle("connected", state === "connected");
  dotEl.classList.toggle("reconnecting", state === "reconnecting");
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
    pendingRequests.clear();
    setConnectionState("disconnected");
    targetSocket.close();
    return false;
  }
}

function forwardSocketCommand(data: unknown): void {
  const request = parseBridgeRequest(data);
  if (!request) {
    return;
  }

  pendingRequests.set(request.id, request);
  parent.postMessage(
    {
      pluginMessage: {
        type: "mcp-command",
        requestId: request.id,
        command: request.command,
        payload: request.payload,
      },
    },
    "*",
  );
}

function connect(initialState: ConnectionState = "disconnected"): void {
  clearReconnectTimer();
  pendingRequests.clear();
  setConnectionState(initialState);

  // Detach the previous socket reference before closing so stale handlers ignore it
  const previousSocket = socket;
  socket = undefined;
  previousSocket?.close();

  const currentSocket = new WebSocket(bridgeUrl);
  socket = currentSocket;

  currentSocket.addEventListener("open", () => {
    if (socket !== currentSocket || !sendAuthMessage(currentSocket)) {
      return;
    }

    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    setConnectionState("connected");
  });

  currentSocket.addEventListener("close", () => {
    if (socket !== currentSocket) {
      return;
    }

    pendingRequests.clear();
    scheduleReconnect();
  });

  currentSocket.addEventListener("error", () => {
    if (socket !== currentSocket) {
      return;
    }

    pendingRequests.clear();
    setConnectionState("disconnected");
  });

  currentSocket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (socket !== currentSocket) {
      return;
    }

    forwardSocketCommand(event.data);
  });
}

function saveAndReconnect(rawToken: string): void {
  const nextToken = rawToken.trim();
  const changed = nextToken !== currentToken;
  currentToken = nextToken;
  tokenInput.value = nextToken;

  if (changed) {
    parent.postMessage(
      {
        pluginMessage: {
          type: "save-bridge-token",
          token: nextToken,
        },
      },
      "*",
    );
  }

  reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  connect("reconnecting");
}

window.onmessage = (event: MessageEvent<unknown>) => {
  if (event.source !== parent) {
    return;
  }

  const message = parseMainMessage(event.data);
  if (!message) {
    return;
  }

  if (message.type === "bridge-token-loaded") {
    if (initialConnectTimer !== undefined) {
      window.clearTimeout(initialConnectTimer);
      initialConnectTimer = undefined;
    }

    currentToken = message.token.trim();
    tokenInput.value = currentToken;
    hasInitialConnectionStarted = true;
    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    connect();
    return;
  }

  const request = pendingRequests.get(message.requestId);
  if (!request) {
    return;
  }

  pendingRequests.delete(message.requestId);

  if (socket?.readyState !== WebSocket.OPEN) {
    return;
  }

  try {
    socket.send(
      JSON.stringify({
        id: message.requestId,
        type: message.type === "mcp-error" ? "error" : "result",
        payload: message.payload,
        error: message.error,
      }),
    );
  } catch (error: unknown) {
    console.error("Failed to send WebSocket response:", error);
    pendingRequests.clear();
    setConnectionState("disconnected");
  }
};

toggleTokenButton.addEventListener("click", () => {
  const isHidden = tokenInput.type === "password";
  tokenInput.type = isHidden ? "text" : "password";
  toggleTokenButton.textContent = isHidden ? "Hide" : "Show";
  toggleTokenButton.setAttribute("aria-label", isHidden ? "Hide token" : "Show token");
  toggleTokenButton.setAttribute("aria-pressed", isHidden ? "true" : "false");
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
