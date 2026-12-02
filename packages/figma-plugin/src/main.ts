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

interface NumberValidationOptions {
  min: number;
  max: number;
  integer?: boolean;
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

const BRIDGE_TOKEN_STORAGE_KEY = "bridgeToken";

figma.showUI(__html__, { width: 320, height: 220, themeColors: true });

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
  return candidate.type === "save-bridge-token" && typeof candidate.token === "string";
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
  if (token.length === 0) {
    if (typeof figma.clientStorage.deleteAsync === "function") {
      await figma.clientStorage.deleteAsync(BRIDGE_TOKEN_STORAGE_KEY);
      return;
    }
    if (typeof figma.clientStorage.setAsync === "function") {
      await figma.clientStorage.setAsync(BRIDGE_TOKEN_STORAGE_KEY, "");
    }
    return;
  }

  if (typeof figma.clientStorage.setAsync === "function") {
    await figma.clientStorage.setAsync(BRIDGE_TOKEN_STORAGE_KEY, token);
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
    try {
      await saveBridgeToken(message.token);
    } catch (error) {
      console.error(
        "Failed to save bridge token:",
        error instanceof Error ? error.message : String(error),
      );
    }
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

async function runCommand(command: string, payload: unknown) {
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

function getFileInfo() {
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

function getSelection(payload: unknown) {
  const depth = readNumber(payload, "depth", DEPTH_DEFAULT, DEPTH_BOUNDS);
  const fileInfo = getFileInfo();

  return {
    fileKey: fileInfo.fileKey,
    rootName: fileInfo.rootName,
    currentPage: fileInfo.currentPage,
    selection: figma.currentPage.selection.map((node) => serializeNode(node, depth)),
  };
}

async function exportSelection(payload: unknown) {
  const selection = figma.currentPage.selection;
  if (selection.length === 0) {
    throw new Error("Select at least one node in Figma before exporting.");
  }

  const format = readString(payload, "format", "SVG", "format must be SVG or PNG.").toUpperCase();
  const scale = readNumber(payload, "scale", SCALE_DEFAULT, SCALE_BOUNDS);

  if (format !== "SVG" && format !== "PNG") {
    throw new Error("format must be SVG or PNG.");
  }

  const exports = await Promise.all(
    selection.map(async (node) => {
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

      return {
        id: node.id,
        name: node.name,
        format,
        mimeType: format === "SVG" ? "image/svg+xml" : "image/png",
        base64: figma.base64Encode(bytes),
      };
    }),
  );

  return { exports };
}

function serializeNode(node: SceneNode, depth: number): SerializedNode {
  const serialized: SerializedNode = {
    id: node.id,
    name: node.name,
    type: node.type,
    visible: "visible" in node ? node.visible : undefined,
    locked: "locked" in node ? node.locked : undefined,
  };

  if ("x" in node) serialized.x = round(node.x);
  if ("y" in node) serialized.y = round(node.y);
  if ("width" in node) serialized.width = round(node.width);
  if ("height" in node) serialized.height = round(node.height);
  if ("fills" in node) serialized.fills = serializePaints(node.fills);
  if ("strokes" in node) serialized.strokes = serializePaints(node.strokes);
  if ("effects" in node) serialized.effects = node.effects;
  if ("layoutMode" in node) serialized.layoutMode = node.layoutMode;
  if ("primaryAxisSizingMode" in node)
    serialized.primaryAxisSizingMode = node.primaryAxisSizingMode;
  if ("counterAxisSizingMode" in node)
    serialized.counterAxisSizingMode = node.counterAxisSizingMode;

  if (depth > 0 && "children" in node) {
    serialized.children = node.children.map((child) => serializeNode(child, depth - 1));
  }

  return serialized;
}

function serializePaints(paints: readonly Paint[] | PluginAPI["mixed"]) {
  if (paints === figma.mixed) return "mixed";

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

function readNumber(
  payload: unknown,
  key: string,
  fallback: number,
  options: NumberValidationOptions,
) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fallback;
  }
  if (!Object.prototype.hasOwnProperty.call(payload, key)) {
    return fallback;
  }

  const value = (payload as Record<string, unknown>)[key];
  if (value === undefined) return fallback;

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(formatNumberRangeError(key, options));
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new Error(formatNumberRangeError(key, options));
  }
  if (value < options.min || value > options.max) {
    throw new Error(formatNumberRangeError(key, options));
  }

  return value;
}

function formatNumberRangeError(key: string, options: NumberValidationOptions) {
  const kind = options.integer ? "an integer" : "a finite number";
  return `${key} must be ${kind} between ${String(options.min)} and ${String(options.max)}.`;
}

function readString(
  payload: unknown,
  key: string,
  fallback: string,
  errorMessage = `${key} must be a string.`,
) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fallback;
  }
  if (!Object.prototype.hasOwnProperty.call(payload, key)) {
    return fallback;
  }

  const value = (payload as Record<string, unknown>)[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new Error(errorMessage);
  }

  return value;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}
