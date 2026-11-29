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

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required UI element: #${id}`);
  }
  return element;
}

const bridgeUrl = "ws://localhost:8787";
const statusEl = requireElement("status");
const dotEl = requireElement("dot");
const urlEl = requireElement("url");
const reconnectButton = requireElement("reconnect");

let socket: WebSocket | undefined;
let reconnectTimer: number | undefined;
let reconnectDelayMs = 500;
const pendingRequests = new Map<string, BridgeRequest>();

urlEl.textContent = bridgeUrl;

function setConnected(connected: boolean) {
  statusEl.textContent = connected ? "Connected" : "Disconnected";
  dotEl.classList.toggle("connected", connected);
}

function scheduleReconnect() {
  if (reconnectTimer !== undefined) return;

  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, reconnectDelayMs);

  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 5000);
}

function clearReconnectTimer() {
  if (reconnectTimer === undefined) return;

  window.clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<BridgeRequest>;
  return (
    candidate.type === "command" &&
    typeof candidate.id === "string" &&
    typeof candidate.command === "string"
  );
}

function isMainResponse(value: unknown): value is MainResponse {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<MainResponse>;
  return (
    (candidate.type === "mcp-result" || candidate.type === "mcp-error") &&
    typeof candidate.requestId === "string"
  );
}

function connect() {
  clearReconnectTimer();

  socket?.close();
  const currentSocket = new WebSocket(bridgeUrl);
  socket = currentSocket;

  currentSocket.addEventListener("open", () => {
    if (socket !== currentSocket) return;

    reconnectDelayMs = 500;
    setConnected(true);
  });

  currentSocket.addEventListener("close", () => {
    if (socket !== currentSocket) return;

    setConnected(false);
    scheduleReconnect();
  });

  currentSocket.addEventListener("error", () => {
    if (socket !== currentSocket) return;

    setConnected(false);
  });

  currentSocket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }

    if (!isBridgeRequest(parsed)) {
      return;
    }

    pendingRequests.set(parsed.id, parsed);
    parent.postMessage(
      {
        pluginMessage: {
          type: "mcp-command",
          requestId: parsed.id,
          command: parsed.command,
          payload: parsed.payload,
        },
      },
      "*",
    );
  });
}

window.onmessage = (event: MessageEvent<unknown>) => {
  if (!event.data || typeof event.data !== "object" || !("pluginMessage" in event.data)) {
    return;
  }

  const message = (event.data as { pluginMessage?: unknown }).pluginMessage;
  if (!isMainResponse(message)) {
    return;
  }

  const request = pendingRequests.get(message.requestId);
  if (!request) return;

  pendingRequests.delete(message.requestId);

  if (socket?.readyState !== WebSocket.OPEN) return;

  socket.send(
    JSON.stringify({
      id: message.requestId,
      type: message.type === "mcp-error" ? "error" : "result",
      payload: message.payload,
      error: message.error,
    }),
  );
};

reconnectButton.addEventListener("click", connect);
connect();
