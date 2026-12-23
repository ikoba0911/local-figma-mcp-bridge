interface CommandMessage {
  type: "mcp-command";
  requestId: string;
  command: string;
  payload?: unknown;
}

interface LoadTokenMessage {
  type: "load-bridge-token";
}

interface SaveTokenMessage {
  type: "save-bridge-token";
  requestId: number;
  token: string;
}

interface SerializedNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  locked?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fills?: unknown;
  strokes?: unknown;
  effects?: unknown;
  layoutMode?: string;
  primaryAxisSizingMode?: string;
  counterAxisSizingMode?: string;
  children?: SerializedNode[];
}

interface FileInfo {
  fileKey: string | undefined;
  rootName: string;
  currentPage: {
    id: string;
    name: string;
    selectionCount: number;
  };
}

interface SelectionResult extends FileInfo {
  selection: SerializedNode[];
  truncated: boolean;
  serializedNodeCount: number;
  maxSerializedNodes: number;
}

interface ExportedNode {
  id: string;
  name: string;
  format: "SVG" | "PNG";
  mimeType: "image/svg+xml" | "image/png";
  base64: string;
}

interface SerializedPaint {
  type: Paint["type"];
  visible: boolean | undefined;
  opacity: number | undefined;
  color?: {
    r: number;
    g: number;
    b: number;
  };
}

interface NumberValidationOptions {
  min: number;
  max: number;
  integer?: boolean;
}

interface TraversalState {
  count: number;
  maxNodes: number;
  truncated: boolean;
}

const DEPTH_DEFAULT = 2;
const DEPTH_BOUNDS: NumberValidationOptions = {
  min: 0,
  max: 5,
  integer: true,
};

const SCALE_DEFAULT = 1;
const SCALE_BOUNDS: NumberValidationOptions = {
  min: 0.1,
  max: 4,
};

// Cap serialized nodes to prevent main-thread freezes and LLM context/WebSocket flooding.
const MAX_SERIALIZED_NODES = 500;
const MAX_EXPORT_NODES = 20;
const MAX_CONCURRENT_SELECTION_EXPORTS = 2;
// Keep cumulative base64 output safely below the MCP server's 16 MiB WebSocket maxPayload.
const MAX_EXPORT_BASE64_BYTES = 10 * 1024 * 1024;

let activeSelectionExports = 0;
const waitingSelectionExports: (() => void)[] = [];

const BRIDGE_TOKEN_STORAGE_KEY = "bridgeToken";

let tokenStorageQueue = Promise.resolve(true);

figma.showUI(__html__, { width: 320, height: 264, themeColors: true });

function isCommandMessage(message: unknown): message is CommandMessage {
  if (!message || typeof message !== "object") {
    return false;
  }

  const candidate = message as Partial<CommandMessage>;
  return (
    candidate.type === "mcp-command" &&
    typeof candidate.requestId === "string" &&
    typeof candidate.command === "string"
  );
}

function isLoadTokenMessage(message: unknown): message is LoadTokenMessage {
  return (
    Boolean(message) &&
    typeof message === "object" &&
    (message as Partial<LoadTokenMessage>).type === "load-bridge-token"
  );
}

function isSaveTokenMessage(message: unknown): message is SaveTokenMessage {
  if (!message || typeof message !== "object") {
    return false;
  }

  const candidate = message as Partial<SaveTokenMessage>;
  return (
    candidate.type === "save-bridge-token" &&
    typeof candidate.requestId === "number" &&
    Number.isSafeInteger(candidate.requestId) &&
    typeof candidate.token === "string"
  );
}

async function loadBridgeToken(): Promise<string> {
  if (typeof figma.clientStorage.getAsync !== "function") {
    return "";
  }

  try {
    const stored: unknown = await figma.clientStorage.getAsync(BRIDGE_TOKEN_STORAGE_KEY);
    return typeof stored === "string" ? stored.trim() : "";
  } catch (error) {
    console.error(
      "Failed to load bridge token:",
      error instanceof Error ? error.message : String(error),
    );
    return "";
  }
}

async function saveBridgeToken(rawToken: string): Promise<void> {
  const token = rawToken.trim();
  if (token.length === 0 && typeof figma.clientStorage.deleteAsync === "function") {
    await figma.clientStorage.deleteAsync(BRIDGE_TOKEN_STORAGE_KEY);
    return;
  }

  // Older hosts can clear the token by writing an empty string
  await figma.clientStorage.setAsync(BRIDGE_TOKEN_STORAGE_KEY, token);
}

async function persistBridgeToken(token: string): Promise<boolean> {
  try {
    await saveBridgeToken(token);
    return true;
  } catch {
    return false;
  }
}

async function handleUiMessage(message: unknown): Promise<void> {
  if (isLoadTokenMessage(message)) {
    const token = await loadBridgeToken();
    figma.ui.postMessage({
      type: "bridge-token-loaded",
      token,
    });
    return;
  }

  if (isSaveTokenMessage(message)) {
    // Apply edits in order so an older write cannot replace the latest stored token
    tokenStorageQueue = tokenStorageQueue.then(() => persistBridgeToken(message.token));
    const success = await tokenStorageQueue;
    figma.ui.postMessage({
      type: "bridge-token-persistence-result",
      requestId: message.requestId,
      success,
    });
    return;
  }

  if (!isCommandMessage(message)) {
    return;
  }

  try {
    const payload = await runCommand(message.command, message.payload);
    figma.ui.postMessage({
      type: "mcp-result",
      requestId: message.requestId,
      payload,
    });
  } catch (error) {
    figma.ui.postMessage({
      type: "mcp-error",
      requestId: message.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

figma.ui.onmessage = (message: unknown) => {
  void handleUiMessage(message);
};

async function runCommand(command: string, payload: unknown): Promise<unknown> {
  switch (command) {
    case "fileInfo":
      return getFileInfo();
    case "getSelection":
      return getSelection(payload);
    case "exportSelection":
      return exportSelection(payload);
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function getFileInfo(): FileInfo {
  return {
    fileKey: figma.fileKey,
    rootName: figma.root.name,
    currentPage: {
      id: figma.currentPage.id,
      name: figma.currentPage.name,
      selectionCount: figma.currentPage.selection.length,
    },
  };
}

function getSelection(payload: unknown): SelectionResult {
  const depth = readNumber(payload, "depth", DEPTH_DEFAULT, DEPTH_BOUNDS);
  const fileInfo = getFileInfo();
  const state: TraversalState = {
    count: 0,
    maxNodes: MAX_SERIALIZED_NODES,
    truncated: false,
  };
  const selection: SerializedNode[] = [];

  for (const node of figma.currentPage.selection) {
    if (state.count >= state.maxNodes) {
      state.truncated = true;
      break;
    }
    selection.push(serializeNode(node, depth, state));
  }

  return {
    fileKey: fileInfo.fileKey,
    rootName: fileInfo.rootName,
    currentPage: fileInfo.currentPage,
    selection,
    truncated: state.truncated,
    serializedNodeCount: state.count,
    maxSerializedNodes: MAX_SERIALIZED_NODES,
  };
}

async function exportSelection(payload: unknown): Promise<{ exports: ExportedNode[] }> {
  const selection = figma.currentPage.selection;
  if (selection.length === 0) {
    throw new Error("Select at least one node in Figma before exporting.");
  }
  if (selection.length > MAX_EXPORT_NODES) {
    throw new Error(
      `Cannot export ${String(selection.length)} selected nodes at once (maximum is ${String(MAX_EXPORT_NODES)}). Select fewer nodes and try again.`,
    );
  }

  const format = readString(payload, "format", "SVG", "format must be SVG or PNG.").toUpperCase();
  const scale = readNumber(payload, "scale", SCALE_DEFAULT, SCALE_BOUNDS);

  if (format !== "SVG" && format !== "PNG") {
    throw new Error("format must be SVG or PNG.");
  }

  const selectedNodes = [...selection];
  if (activeSelectionExports < MAX_CONCURRENT_SELECTION_EXPORTS) {
    activeSelectionExports += 1;
  } else {
    await new Promise<void>((resolve) => waitingSelectionExports.push(resolve));
  }

  try {
    return await exportNodes(selectedNodes, format, scale);
  } finally {
    const nextExport = waitingSelectionExports.shift();
    if (nextExport) {
      // Transfer the occupied slot directly to the oldest waiting request.
      nextExport();
    } else {
      activeSelectionExports -= 1;
    }
  }
}

async function exportNodes(
  selection: readonly SceneNode[],
  format: ExportedNode["format"],
  scale: number,
): Promise<{ exports: ExportedNode[] }> {
  let totalBase64Bytes = 0;
  const exports: ExportedNode[] = [];

  // Export sequentially so oversized selections fail fast without buffering all nodes in memory.
  for (const node of selection) {
    const bytes = await node.exportAsync(
      format === "SVG"
        ? { format: "SVG" }
        : {
            format: "PNG",
            constraint: {
              type: "SCALE",
              value: scale,
            },
          },
    );

    const estimatedBase64Bytes = Math.ceil(bytes.byteLength / 3) * 4;
    if (totalBase64Bytes + estimatedBase64Bytes > MAX_EXPORT_BASE64_BYTES) {
      throw new Error(formatExportSizeError(format, MAX_EXPORT_BASE64_BYTES));
    }

    const base64 = figma.base64Encode(bytes);
    totalBase64Bytes += base64.length;
    if (totalBase64Bytes > MAX_EXPORT_BASE64_BYTES) {
      throw new Error(formatExportSizeError(format, MAX_EXPORT_BASE64_BYTES));
    }

    exports.push({
      id: node.id,
      name: node.name,
      format,
      mimeType: format === "SVG" ? "image/svg+xml" : "image/png",
      base64,
    });
  }

  return { exports };
}

function formatExportSizeError(format: string, maxBytes: number): string {
  const maxMiB = String(Math.round((maxBytes / (1024 * 1024)) * 10) / 10);
  const hint =
    format === "PNG"
      ? "Select fewer nodes, lower the scale, or export as SVG."
      : "Select fewer or simpler nodes and try again.";
  return `Exported payload exceeds the ${maxMiB} MiB base64 size limit. ${hint}`;
}

function applyNodeMetadata(node: SceneNode, serialized: SerializedNode): void {
  if ("visible" in node) {
    serialized.visible = node.visible;
  }
  if ("locked" in node) {
    serialized.locked = node.locked;
  }
  if ("x" in node) {
    serialized.x = round(node.x);
  }
  if ("y" in node) {
    serialized.y = round(node.y);
  }
  if ("width" in node) {
    serialized.width = round(node.width);
  }
  if ("height" in node) {
    serialized.height = round(node.height);
  }
}

function applyNodeStyling(node: SceneNode, serialized: SerializedNode): void {
  if ("fills" in node) {
    serialized.fills = serializePaints(node.fills);
  }
  if ("strokes" in node) {
    serialized.strokes = serializePaints(node.strokes);
  }
  if ("effects" in node) {
    serialized.effects = node.effects;
  }
  if ("layoutMode" in node) {
    serialized.layoutMode = node.layoutMode;
  }
  if ("primaryAxisSizingMode" in node) {
    serialized.primaryAxisSizingMode = node.primaryAxisSizingMode;
  }
  if ("counterAxisSizingMode" in node) {
    serialized.counterAxisSizingMode = node.counterAxisSizingMode;
  }
}

function serializeChildren(
  node: SceneNode,
  depth: number,
  state: TraversalState,
): SerializedNode[] | undefined {
  if (depth <= 0 || !("children" in node)) {
    return undefined;
  }

  const children: SerializedNode[] = [];
  for (const child of node.children) {
    if (state.count >= state.maxNodes) {
      state.truncated = true;
      break;
    }
    children.push(serializeNode(child, depth - 1, state));
  }

  if (children.length > 0 || node.children.length === 0) {
    return children;
  }
  return undefined;
}

function serializeNode(node: SceneNode, depth: number, state: TraversalState): SerializedNode {
  state.count += 1;
  const serialized: SerializedNode = {
    id: node.id,
    name: node.name,
    type: node.type,
  };

  applyNodeMetadata(node, serialized);
  applyNodeStyling(node, serialized);

  const children = serializeChildren(node, depth, state);
  if (children !== undefined) {
    serialized.children = children;
  }

  return serialized;
}

function serializePaints(
  paints: readonly Paint[] | PluginAPI["mixed"],
): SerializedPaint[] | "mixed" {
  if (paints === figma.mixed) {
    return "mixed";
  }

  return paints.map((paint) => {
    if (paint.type === "SOLID") {
      return {
        type: paint.type,
        visible: paint.visible,
        opacity: paint.opacity,
        color: {
          r: round(paint.color.r * 255),
          g: round(paint.color.g * 255),
          b: round(paint.color.b * 255),
        },
      };
    }

    return {
      type: paint.type,
      visible: paint.visible,
      opacity: paint.opacity,
    };
  });
}

function readPayloadProperty(payload: unknown, key: string): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(payload, key)) {
    return undefined;
  }

  return (payload as Record<string, unknown>)[key];
}

function readNumber(
  payload: unknown,
  key: string,
  fallback: number,
  options: NumberValidationOptions,
): number {
  const value = readPayloadProperty(payload, key);
  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(formatNumberRangeError(key, options));
  }
  if ((options.integer && !Number.isInteger(value)) || value < options.min || value > options.max) {
    throw new Error(formatNumberRangeError(key, options));
  }

  return value;
}

function formatNumberRangeError(key: string, options: NumberValidationOptions): string {
  const kind = options.integer ? "an integer" : "a finite number";
  return `${key} must be ${kind} between ${String(options.min)} and ${String(options.max)}.`;
}

function readString(
  payload: unknown,
  key: string,
  fallback: string,
  errorMessage = `${key} must be a string.`,
): string {
  const value = readPayloadProperty(payload, key);
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new Error(errorMessage);
  }

  return value;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
