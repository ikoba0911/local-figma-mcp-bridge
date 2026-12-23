"use strict";
(() => {
  // src/main.ts
  var DEPTH_DEFAULT = 2;
  var DEPTH_BOUNDS = {
    min: 0,
    max: 5,
    integer: true
  };
  var SCALE_DEFAULT = 1;
  var SCALE_BOUNDS = {
    min: 0.1,
    max: 4
  };
  var MAX_SERIALIZED_NODES = 500;
  var MAX_EXPORT_NODES = 20;
  var MAX_CONCURRENT_SELECTION_EXPORTS = 2;
  var MAX_EXPORT_BASE64_BYTES = 10 * 1024 * 1024;
  var activeSelectionExports = 0;
  var waitingSelectionExports = [];
  var BRIDGE_TOKEN_STORAGE_KEY = "bridgeToken";
  var tokenStorageQueue = Promise.resolve(true);
  figma.showUI(__html__, { width: 320, height: 264, themeColors: true });
  function isCommandMessage(message) {
    if (!message || typeof message !== "object") {
      return false;
    }
    const candidate = message;
    return candidate.type === "mcp-command" && typeof candidate.requestId === "string" && typeof candidate.command === "string";
  }
  function isLoadTokenMessage(message) {
    return Boolean(message) && typeof message === "object" && message.type === "load-bridge-token";
  }
  function isSaveTokenMessage(message) {
    if (!message || typeof message !== "object") {
      return false;
    }
    const candidate = message;
    return candidate.type === "save-bridge-token" && typeof candidate.requestId === "number" && Number.isSafeInteger(candidate.requestId) && typeof candidate.token === "string";
  }
  async function loadBridgeToken() {
    if (typeof figma.clientStorage.getAsync !== "function") {
      return "";
    }
    try {
      const stored = await figma.clientStorage.getAsync(BRIDGE_TOKEN_STORAGE_KEY);
      return typeof stored === "string" ? stored.trim() : "";
    } catch (error) {
      console.error(
        "Failed to load bridge token:",
        error instanceof Error ? error.message : String(error)
      );
      return "";
    }
  }
  async function saveBridgeToken(rawToken) {
    const token = rawToken.trim();
    if (token.length === 0 && typeof figma.clientStorage.deleteAsync === "function") {
      await figma.clientStorage.deleteAsync(BRIDGE_TOKEN_STORAGE_KEY);
      return;
    }
    await figma.clientStorage.setAsync(BRIDGE_TOKEN_STORAGE_KEY, token);
  }
  async function persistBridgeToken(token) {
    try {
      await saveBridgeToken(token);
      return true;
    } catch (e) {
      return false;
    }
  }
  async function handleUiMessage(message) {
    if (isLoadTokenMessage(message)) {
      const token = await loadBridgeToken();
      figma.ui.postMessage({
        type: "bridge-token-loaded",
        token
      });
      return;
    }
    if (isSaveTokenMessage(message)) {
      tokenStorageQueue = tokenStorageQueue.then(() => persistBridgeToken(message.token));
      const success = await tokenStorageQueue;
      figma.ui.postMessage({
        type: "bridge-token-persistence-result",
        requestId: message.requestId,
        success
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
        payload
      });
    } catch (error) {
      figma.ui.postMessage({
        type: "mcp-error",
        requestId: message.requestId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  figma.ui.onmessage = (message) => {
    void handleUiMessage(message);
  };
  async function runCommand(command, payload) {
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
        selectionCount: figma.currentPage.selection.length
      }
    };
  }
  function getSelection(payload) {
    const depth = readNumber(payload, "depth", DEPTH_DEFAULT, DEPTH_BOUNDS);
    const fileInfo = getFileInfo();
    const state = {
      count: 0,
      maxNodes: MAX_SERIALIZED_NODES,
      truncated: false
    };
    const selection = [];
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
      maxSerializedNodes: MAX_SERIALIZED_NODES
    };
  }
  async function exportSelection(payload) {
    const selection = figma.currentPage.selection;
    if (selection.length === 0) {
      throw new Error("Select at least one node in Figma before exporting.");
    }
    if (selection.length > MAX_EXPORT_NODES) {
      throw new Error(
        `Cannot export ${String(selection.length)} selected nodes at once (maximum is ${String(MAX_EXPORT_NODES)}). Select fewer nodes and try again.`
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
      await new Promise((resolve) => waitingSelectionExports.push(resolve));
    }
    try {
      return await exportNodes(selectedNodes, format, scale);
    } finally {
      const nextExport = waitingSelectionExports.shift();
      if (nextExport) {
        nextExport();
      } else {
        activeSelectionExports -= 1;
      }
    }
  }
  async function exportNodes(selection, format, scale) {
    let totalBase64Bytes = 0;
    const exports = [];
    for (const node of selection) {
      const bytes = await node.exportAsync(
        format === "SVG" ? { format: "SVG" } : {
          format: "PNG",
          constraint: {
            type: "SCALE",
            value: scale
          }
        }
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
        base64
      });
    }
    return { exports };
  }
  function formatExportSizeError(format, maxBytes) {
    const maxMiB = String(Math.round(maxBytes / (1024 * 1024) * 10) / 10);
    const hint = format === "PNG" ? "Select fewer nodes, lower the scale, or export as SVG." : "Select fewer or simpler nodes and try again.";
    return `Exported payload exceeds the ${maxMiB} MiB base64 size limit. ${hint}`;
  }
  function applyNodeMetadata(node, serialized) {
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
  function applyNodeStyling(node, serialized) {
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
  function serializeChildren(node, depth, state) {
    if (depth <= 0 || !("children" in node)) {
      return void 0;
    }
    const children = [];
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
    return void 0;
  }
  function serializeNode(node, depth, state) {
    state.count += 1;
    const serialized = {
      id: node.id,
      name: node.name,
      type: node.type
    };
    applyNodeMetadata(node, serialized);
    applyNodeStyling(node, serialized);
    const children = serializeChildren(node, depth, state);
    if (children !== void 0) {
      serialized.children = children;
    }
    return serialized;
  }
  function serializePaints(paints) {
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
            b: round(paint.color.b * 255)
          }
        };
      }
      return {
        type: paint.type,
        visible: paint.visible,
        opacity: paint.opacity
      };
    });
  }
  function readPayloadProperty(payload, key) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return void 0;
    }
    if (!Object.prototype.hasOwnProperty.call(payload, key)) {
      return void 0;
    }
    return payload[key];
  }
  function readNumber(payload, key, fallback, options) {
    const value = readPayloadProperty(payload, key);
    if (value === void 0) {
      return fallback;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(formatNumberRangeError(key, options));
    }
    if (options.integer && !Number.isInteger(value) || value < options.min || value > options.max) {
      throw new Error(formatNumberRangeError(key, options));
    }
    return value;
  }
  function formatNumberRangeError(key, options) {
    const kind = options.integer ? "an integer" : "a finite number";
    return `${key} must be ${kind} between ${String(options.min)} and ${String(options.max)}.`;
  }
  function readString(payload, key, fallback, errorMessage = `${key} must be a string.`) {
    const value = readPayloadProperty(payload, key);
    if (value === void 0) {
      return fallback;
    }
    if (typeof value !== "string") {
      throw new Error(errorMessage);
    }
    return value;
  }
  function round(value) {
    return Math.round(value * 100) / 100;
  }
})();
