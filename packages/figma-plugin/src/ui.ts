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

type ConnectionState = "connected" | "disconnected" | "reconnecting";

const bridgeUrl = "ws://localhost:8787";
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5000;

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

const statusEl = requireElement("status");
const dotEl = requireElement("dot");
const urlEl = requireElement("url");
const hintEl = requireElement("hint");
const reconnectButton = requireElement("reconnect");

let socket: WebSocket | undefined;
let reconnectTimer: number | undefined;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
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

  if (!isRecord(parsed) || parsed.type !== "command") {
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

function parseMainResponse(data: unknown): MainResponse | null {
  if (!isRecord(data)) {
    return null;
  }

  const pluginMessage = data.pluginMessage;
  if (!isRecord(pluginMessage)) {
    return null;
  }
  if (pluginMessage.type !== "mcp-result" && pluginMessage.type !== "mcp-error") {
    return null;
  }
  if (!isNonEmptyString(pluginMessage.requestId)) {
    return null;
  }

  return {
    type: pluginMessage.type,
    requestId: pluginMessage.requestId,
    payload: pluginMessage.payload,
    error: typeof pluginMessage.error === "string" ? pluginMessage.error : undefined,
  };
}

function setConnectionState(state: ConnectionState) {
  const { status, hint } = CONNECTION_UI[state];
  statusEl.textContent = status;
  hintEl.textContent = hint;
  dotEl.classList.toggle("connected", state === "connected");
  dotEl.classList.toggle("reconnecting", state === "reconnecting");
}

function scheduleReconnect() {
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

function clearReconnectTimer() {
  if (reconnectTimer === undefined) {
    return;
  }

  window.clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function connect(initialState: ConnectionState = "disconnected") {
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
    if (socket !== currentSocket) {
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

    const request = parseBridgeRequest(event.data);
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
  });
}

window.onmessage = (event: MessageEvent<unknown>) => {
  const message = parseMainResponse(event.data);
  if (!message) {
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

  socket.send(
    JSON.stringify({
      id: message.requestId,
      type: message.type === "mcp-error" ? "error" : "result",
      payload: message.payload,
      error: message.error,
    }),
  );
};

reconnectButton.addEventListener("click", () => {
  reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  connect("reconnecting");
});

connect();
