import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const testDir = dirname(fileURLToPath(import.meta.url));
const mainBundlePath = join(testDir, "..", "packages", "figma-plugin", "dist", "main.js");
const mainBundleSource = await readFile(mainBundlePath, "utf8");

function createPluginHarness(overrides = {}) {
  const mixedSymbol = Symbol("figma.mixed");
  const postedMessages = [];
  const pendingWaiters = [];
  const showUICalls = [];
  const storage = new Map();

  const figma = {
    mixed: mixedSymbol,
    fileKey: "test-file-key",
    root: { name: "Design System" },
    currentPage: {
      id: "0:1",
      name: "Components",
      selection: [],
    },
    clientStorage: {
      async getAsync(key) {
        return storage.get(key);
      },
      async setAsync(key, value) {
        storage.set(key, value);
      },
      async deleteAsync(key) {
        storage.delete(key);
      },
    },
    showUI(html, options) {
      showUICalls.push({ html, options: structuredClone(options) });
    },
    base64Encode(bytes) {
      return Buffer.from(bytes).toString("base64");
    },
    ui: {
      onmessage: undefined,
      postMessage(message) {
        postedMessages.push(structuredClone(message));
        const waiter = pendingWaiters.shift();
        if (waiter) {
          waiter();
        }
      },
    },
    ...overrides,
  };

  const context = vm.createContext({
    figma,
    __html__: "<html><body>Mock UI</body></html>",
    btoa: globalThis.btoa,
    Uint8Array,
  });

  vm.runInContext(mainBundleSource, context, { filename: "figma-plugin/dist/main.js" });

  async function sendUiMessageForPost(message) {
    const startIndex = postedMessages.length;
    const posted = new Promise((resolve) => {
      pendingWaiters.push(resolve);
    });
    figma.ui.onmessage(message);
    await posted;
    return postedMessages[startIndex];
  }

  async function sendCommand(command, payload, requestId = "req-1") {
    return sendUiMessageForPost({
      type: "mcp-command",
      requestId,
      command,
      payload,
    });
  }

  return {
    figma,
    mixedSymbol,
    postedMessages,
    showUICalls,
    storage,
    sendCommand,
    sendUiMessageForPost,
  };
}

describe("Figma plugin main bundle behavior", () => {
  it("opens the plugin UI on startup and ignores non-command messages", async () => {
    const { figma, postedMessages, showUICalls } = createPluginHarness();

    assert.equal(showUICalls.length, 1);
    assert.equal(showUICalls[0].html, "<html><body>Mock UI</body></html>");
    assert.deepEqual(showUICalls[0].options, { width: 320, height: 220, themeColors: true });
    assert.equal(typeof figma.ui.onmessage, "function");

    await figma.ui.onmessage({ type: "other-event", requestId: "ignored" });
    assert.equal(postedMessages.length, 0);
  });

  it("loads, persists, and clears the optional bridge token via clientStorage", async () => {
    const { figma, storage, sendUiMessageForPost } = createPluginHarness();

    const initial = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(initial, { type: "bridge-token-loaded", token: "" });

    figma.ui.onmessage({ type: "save-bridge-token", token: "  secret-token-123  " });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(storage.get("bridgeToken"), "secret-token-123");

    const loaded = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(loaded, {
      type: "bridge-token-loaded",
      token: "secret-token-123",
    });

    figma.ui.onmessage({ type: "save-bridge-token", token: "   " });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(storage.has("bridgeToken"), false);

    const cleared = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(cleared, { type: "bridge-token-loaded", token: "" });
  });

  it("returns file and current page metadata for fileInfo", async () => {
    const { sendCommand } = createPluginHarness({
      fileKey: "abc123",
      root: { name: "Mobile App" },
      currentPage: {
        id: "1:2",
        name: "Checkout",
        selection: [{ id: "10:1", name: "Card", type: "FRAME" }],
      },
    });

    const response = await sendCommand("fileInfo", undefined, "req-file-info");
    assert.deepEqual(response, {
      type: "mcp-result",
      requestId: "req-file-info",
      payload: {
        fileKey: "abc123",
        rootName: "Mobile App",
        currentPage: {
          id: "1:2",
          name: "Checkout",
          selectionCount: 1,
        },
      },
    });
  });

  it("serializes selected nodes, paints, rounding, and traversal depth for getSelection", async () => {
    const mixed = Symbol("mixed");
    const grandchild = {
      id: "3:1",
      name: "Label",
      type: "TEXT",
      visible: true,
      locked: false,
      x: 1.234,
      y: 2.678,
      width: 40.555,
      height: 16.004,
    };
    const child = {
      id: "2:1",
      name: "Inner",
      type: "FRAME",
      visible: true,
      locked: true,
      fills: mixed,
      children: [grandchild],
    };
    const rootNode = {
      id: "1:1",
      name: "Button",
      type: "FRAME",
      visible: true,
      locked: false,
      x: 10.126,
      y: 20.994,
      width: 120.5,
      height: 44.123,
      fills: [
        { type: "SOLID", visible: true, opacity: 1, color: { r: 1, g: 0.5, b: 0 } },
        { type: "GRADIENT_LINEAR", visible: false, opacity: 0.5 },
      ],
      strokes: [{ type: "SOLID", visible: true, opacity: 0.8, color: { r: 0, g: 0, b: 1 } }],
      effects: [{ type: "DROP_SHADOW", visible: true }],
      layoutMode: "HORIZONTAL",
      primaryAxisSizingMode: "AUTO",
      counterAxisSizingMode: "FIXED",
      children: [child],
    };

    const { sendCommand } = createPluginHarness({
      mixed,
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [rootNode],
      },
    });

    const depthZero = await sendCommand("getSelection", { depth: 0 }, "req-d0");
    assert.equal(depthZero.type, "mcp-result");
    const serializedD0 = depthZero.payload.selection[0];
    assert.equal(serializedD0.x, 10.13);
    assert.equal(serializedD0.y, 20.99);
    assert.equal(serializedD0.width, 120.5);
    assert.equal(serializedD0.height, 44.12);
    assert.deepEqual(serializedD0.fills, [
      { type: "SOLID", visible: true, opacity: 1, color: { r: 255, g: 127.5, b: 0 } },
      { type: "GRADIENT_LINEAR", visible: false, opacity: 0.5 },
    ]);
    assert.deepEqual(serializedD0.strokes, [
      { type: "SOLID", visible: true, opacity: 0.8, color: { r: 0, g: 0, b: 255 } },
    ]);
    assert.equal(serializedD0.layoutMode, "HORIZONTAL");
    assert.equal(serializedD0.children, undefined);

    const depthOne = await sendCommand("getSelection", { depth: 1 }, "req-d1");
    assert.equal(depthOne.payload.selection[0].children.length, 1);
    assert.equal(depthOne.payload.selection[0].children[0].fills, "mixed");
    assert.equal(depthOne.payload.selection[0].children[0].children, undefined);

    // Omitted or undefined depth falls back to default depth 2
    for (const [label, payload] of [
      ["omitted", {}],
      ["undefined", { depth: undefined }],
    ]) {
      const defaultDepth = await sendCommand("getSelection", payload, `req-d-default-${label}`);
      assert.equal(defaultDepth.type, "mcp-result");
      assert.equal(defaultDepth.payload.selection[0].children[0].children.length, 1);
      assert.equal(defaultDepth.payload.selection[0].children[0].children[0].id, "3:1");
      assert.equal(defaultDepth.payload.selection[0].children[0].children[0].x, 1.23);
    }

    // Invalid depth values return a validation error
    for (const [label, invalidDepth] of [
      ["string", "invalid"],
      ["nan", Number.NaN],
      ["float", 1.5],
      ["negative", -1],
      ["too-large", 6],
    ]) {
      const invalidRes = await sendCommand(
        "getSelection",
        { depth: invalidDepth },
        `req-d-invalid-${label}`,
      );
      assert.equal(invalidRes.type, "mcp-error");
      assert.equal(invalidRes.error, "depth must be an integer between 0 and 5.");
    }
  });

  it("exports SVG and PNG selections as base64 and validates selection/format errors", async () => {
    const emptyHarness = createPluginHarness();
    const emptyRes = await emptyHarness.sendCommand("exportSelection", {}, "req-empty");
    assert.equal(emptyRes.type, "mcp-error");
    assert.match(emptyRes.error, /Select at least one node/);

    const exportCalls = [];
    const svgBytes = new TextEncoder().encode("<svg></svg>");
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const harness = createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [
          {
            id: "5:1",
            name: "Icon",
            type: "VECTOR",
            async exportAsync(settings) {
              exportCalls.push(structuredClone(settings));
              return settings.format === "SVG" ? svgBytes : pngBytes;
            },
          },
        ],
      },
    });

    const svgRes = await harness.sendCommand("exportSelection", undefined, "req-svg");
    assert.equal(svgRes.type, "mcp-result");
    assert.deepEqual(exportCalls[0], { format: "SVG" });
    assert.deepEqual(svgRes.payload.exports, [
      {
        id: "5:1",
        name: "Icon",
        format: "SVG",
        mimeType: "image/svg+xml",
        base64: Buffer.from(svgBytes).toString("base64"),
      },
    ]);

    const pngRes = await harness.sendCommand(
      "exportSelection",
      { format: "png", scale: 2 },
      "req-png",
    );
    assert.equal(pngRes.type, "mcp-result");
    assert.deepEqual(exportCalls[1], {
      format: "PNG",
      constraint: { type: "SCALE", value: 2 },
    });
    assert.deepEqual(pngRes.payload.exports, [
      {
        id: "5:1",
        name: "Icon",
        format: "PNG",
        mimeType: "image/png",
        base64: Buffer.from(pngBytes).toString("base64"),
      },
    ]);

    const invalidFormatRes = await harness.sendCommand(
      "exportSelection",
      { format: "GIF" },
      "req-bad-format",
    );
    assert.equal(invalidFormatRes.type, "mcp-error");
    assert.match(invalidFormatRes.error, /SVG or PNG/);

    for (const [label, invalidFormat] of [
      ["number", 123],
      ["null", null],
      ["boolean", true],
      ["object", { value: "SVG" }],
    ]) {
      const nonStringRes = await harness.sendCommand(
        "exportSelection",
        { format: invalidFormat },
        `req-non-string-format-${label}`,
      );
      assert.equal(nonStringRes.type, "mcp-error");
      assert.equal(nonStringRes.error, "format must be SVG or PNG.");
    }
  });

  it("exports multiple selected nodes in exportSelection", async () => {
    const firstSvg = new TextEncoder().encode("<svg id='1'></svg>");
    const secondSvg = new TextEncoder().encode("<svg id='2'></svg>");
    const harness = createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [
          {
            id: "6:1",
            name: "First",
            type: "FRAME",
            async exportAsync() {
              return firstSvg;
            },
          },
          {
            id: "6:2",
            name: "Second",
            type: "FRAME",
            async exportAsync() {
              return secondSvg;
            },
          },
        ],
      },
    });

    const multiRes = await harness.sendCommand("exportSelection", {}, "req-multi");
    assert.equal(multiRes.type, "mcp-result");
    assert.deepEqual(multiRes.payload.exports, [
      {
        id: "6:1",
        name: "First",
        format: "SVG",
        mimeType: "image/svg+xml",
        base64: Buffer.from(firstSvg).toString("base64"),
      },
      {
        id: "6:2",
        name: "Second",
        format: "SVG",
        mimeType: "image/svg+xml",
        base64: Buffer.from(secondSvg).toString("base64"),
      },
    ]);
  });

  it("returns mcp-error for unknown commands", async () => {
    const { sendCommand } = createPluginHarness();
    const response = await sendCommand("nonExistentCommand", {}, "req-unknown");
    assert.deepEqual(response, {
      type: "mcp-error",
      requestId: "req-unknown",
      error: "Unknown command: nonExistentCommand",
    });
  });
});
