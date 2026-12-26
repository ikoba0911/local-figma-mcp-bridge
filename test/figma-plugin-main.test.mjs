import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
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
    assert.deepEqual(showUICalls[0].options, { width: 320, height: 264, themeColors: true });
    assert.equal(typeof figma.ui.onmessage, "function");

    await figma.ui.onmessage({ type: "other-event", requestId: "ignored" });
    assert.equal(postedMessages.length, 0);
  });

  it("loads, persists, and clears the optional bridge token via clientStorage", async () => {
    const { storage, sendUiMessageForPost } = createPluginHarness();

    const initial = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(initial, { type: "bridge-token-loaded", token: "" });

    const saved = await sendUiMessageForPost({
      type: "save-bridge-token",
      requestId: 1,
      token: "  secret-token-123  ",
    });
    assert.deepEqual(saved, {
      type: "bridge-token-persistence-result",
      requestId: 1,
      success: true,
    });
    assert.equal(storage.get("bridgeToken"), "secret-token-123");

    const loaded = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(loaded, {
      type: "bridge-token-loaded",
      token: "secret-token-123",
    });

    const deleted = await sendUiMessageForPost({
      type: "save-bridge-token",
      requestId: 2,
      token: "   ",
    });
    assert.deepEqual(deleted, {
      type: "bridge-token-persistence-result",
      requestId: 2,
      success: true,
    });
    assert.equal(storage.has("bridgeToken"), false);

    const cleared = await sendUiMessageForPost({ type: "load-bridge-token" });
    assert.deepEqual(cleared, { type: "bridge-token-loaded", token: "" });
  });

  for (const [operation, method, token] of [
    ["save", "setAsync", "test-token"],
    ["clear", "deleteAsync", ""],
  ]) {
    it(`reports a rejected ${operation} without exposing details and accepts a retry`, async () => {
      const { figma, storage, sendUiMessageForPost } = createPluginHarness();
      storage.set("bridgeToken", "previous-token");
      const originalMethod = figma.clientStorage[method];
      figma.clientStorage[method] = async () => {
        throw new Error("Private storage detail: previous-token");
      };

      const failed = await sendUiMessageForPost({ type: "save-bridge-token", requestId: 1, token });
      assert.deepEqual(failed, {
        type: "bridge-token-persistence-result",
        requestId: 1,
        success: false,
      });
      assert.equal(storage.get("bridgeToken"), "previous-token");

      figma.clientStorage[method] = originalMethod;
      const retried = await sendUiMessageForPost({
        type: "save-bridge-token",
        requestId: 2,
        token,
      });
      assert.deepEqual(retried, {
        type: "bridge-token-persistence-result",
        requestId: 2,
        success: true,
      });
      assert.equal(storage.get("bridgeToken"), token || undefined);
    });
  }

  it("applies a clear after a pending save so the newer edit wins in storage", async () => {
    const { figma, storage, sendUiMessageForPost } = createPluginHarness();
    const { promise, resolve } = Promise.withResolvers();
    figma.clientStorage.setAsync = async (key, value) => {
      await promise;
      storage.set(key, value);
    };
    const save = sendUiMessageForPost({
      type: "save-bridge-token",
      requestId: 1,
      token: "test-token",
    });
    figma.ui.onmessage({ type: "save-bridge-token", requestId: 2, token: "" });
    resolve();
    assert.equal((await save).requestId, 1);
    await new Promise((settle) => setImmediate(settle));
    assert.equal(storage.has("bridgeToken"), false);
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

  it("queues selection exports in arrival order and releases slots when renders settle", async () => {
    const { figma, postedMessages } = createPluginHarness();
    const started = [];
    const requestIds = ["first", "second", "third", "fourth"];
    const renders = requestIds.map((requestId) => {
      const render = Promise.withResolvers();
      figma.currentPage.selection = [
        {
          id: requestId,
          name: requestId,
          exportAsync() {
            started.push(requestId);
            return render.promise;
          },
        },
      ];
      figma.ui.onmessage({ type: "mcp-command", command: "exportSelection", requestId });
      return render;
    });

    const bytes = Uint8Array.of(1, 2, 3);
    await nextTurn();
    assert.deepEqual(started, requestIds.slice(0, 2));
    assert.deepEqual(postedMessages, []);

    renders[1].reject("Render failed");
    await nextTurn();
    assert.deepEqual(started, requestIds.slice(0, 3));
    assert.deepEqual(postedMessages, [
      { type: "mcp-error", requestId: "second", error: "Render failed" },
    ]);

    renders[2].resolve(bytes);
    await nextTurn();
    assert.deepEqual(started, requestIds);
    assert.equal(postedMessages[1].payload.exports[0].id, "third");

    renders[0].resolve(bytes);
    renders[3].resolve(bytes);
    await nextTurn();
    assert.deepEqual(
      postedMessages.slice(1).map(({ type, requestId, payload }) => ({
        type,
        requestId,
        nodeId: payload.exports[0].id,
      })),
      ["third", "first", "fourth"].map((requestId) => ({
        type: "mcp-result",
        requestId,
        nodeId: requestId,
      })),
    );

    figma.ui.onmessage({
      type: "mcp-command",
      command: "exportSelection",
      requestId: "after-queue",
    });
    await nextTurn();
    assert.equal(postedMessages.at(-1).requestId, "after-queue");
    assert.equal(postedMessages.at(-1).type, "mcp-result");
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

  it("truncates getSelection when total serialized nodes exceed the cap", async () => {
    function countSerializedNodes(nodes) {
      let total = 0;
      for (const node of nodes) {
        total += 1;
        if (Array.isArray(node.children)) {
          total += countSerializedNodes(node.children);
        }
      }
      return total;
    }

    const smallRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [
          {
            id: "1:1",
            name: "Card",
            type: "FRAME",
            children: [{ id: "1:2", name: "Title", type: "TEXT" }],
          },
        ],
      },
    }).sendCommand("getSelection", { depth: 1 }, "req-small");

    assert.equal(smallRes.type, "mcp-result");
    assert.equal(smallRes.payload.truncated, false);
    assert.equal(smallRes.payload.serializedNodeCount, 2);
    assert.equal(smallRes.payload.maxSerializedNodes, 500);

    // 1 root + 600 children exceeds MAX_SERIALIZED_NODES (500)
    const manyChildren = Array.from({ length: 600 }, (_, index) => ({
      id: `2:${String(index + 1)}`,
      name: `Child ${String(index + 1)}`,
      type: "RECTANGLE",
    }));
    const nestedRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [
          {
            id: "2:0",
            name: "Huge Frame",
            type: "FRAME",
            children: manyChildren,
          },
        ],
      },
    }).sendCommand("getSelection", { depth: 1 }, "req-nested-cap");

    assert.equal(nestedRes.type, "mcp-result");
    assert.equal(nestedRes.payload.truncated, true);
    assert.equal(nestedRes.payload.serializedNodeCount, 500);
    assert.equal(nestedRes.payload.maxSerializedNodes, 500);
    assert.equal(countSerializedNodes(nestedRes.payload.selection), 500);
    assert.equal(nestedRes.payload.selection[0].children.length, 499);

    // 550 root nodes also stops at 500
    const manyRoots = Array.from({ length: 550 }, (_, index) => ({
      id: `3:${String(index + 1)}`,
      name: `Root ${String(index + 1)}`,
      type: "FRAME",
    }));
    const rootsRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: manyRoots,
      },
    }).sendCommand("getSelection", { depth: 0 }, "req-roots-cap");

    assert.equal(rootsRes.type, "mcp-result");
    assert.equal(rootsRes.payload.truncated, true);
    assert.equal(rootsRes.payload.serializedNodeCount, 500);
    assert.equal(rootsRes.payload.selection.length, 500);
  });

  it("rejects exportSelection when selection count or cumulative payload exceeds limits", async () => {
    let overCountExportCalls = 0;
    const overCountSelection = Array.from({ length: 21 }, (_, index) => ({
      id: `7:${String(index + 1)}`,
      name: `Node ${String(index + 1)}`,
      type: "FRAME",
      async exportAsync() {
        overCountExportCalls += 1;
        return new Uint8Array([1, 2, 3]);
      },
    }));

    const overCountRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: overCountSelection,
      },
    }).sendCommand("exportSelection", {}, "req-over-count");

    assert.equal(overCountRes.type, "mcp-error");
    assert.match(overCountRes.error, /21 selected nodes.*maximum is 20/);
    assert.equal(overCountExportCalls, 0);

    // 8 MiB raw bytes -> ~10.67 MiB base64 (> 10 MiB limit)
    const oversizedBytes = new Uint8Array(8 * 1024 * 1024);
    const oversizedPngRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: [
          {
            id: "8:1",
            name: "Huge Artboard",
            type: "FRAME",
            async exportAsync() {
              return oversizedBytes;
            },
          },
        ],
      },
    }).sendCommand("exportSelection", { format: "PNG", scale: 4 }, "req-oversized-png");

    assert.equal(oversizedPngRes.type, "mcp-error");
    assert.match(oversizedPngRes.error, /10 MiB base64 size limit/);
    assert.match(oversizedPngRes.error, /lower the scale/i);

    // Cumulative size across nodes: 3 MiB raw = 4 MiB base64 each; 3rd node hits 12 MiB > 10 MiB
    const chunkBytes = new Uint8Array(3 * 1024 * 1024);
    const exportedNodeIds = [];
    const cumulativeRes = await createPluginHarness({
      currentPage: {
        id: "0:1",
        name: "Page 1",
        selection: ["9:1", "9:2", "9:3", "9:4"].map((id) => ({
          id,
          name: `Frame ${id}`,
          type: "FRAME",
          async exportAsync() {
            exportedNodeIds.push(id);
            return chunkBytes;
          },
        })),
      },
    }).sendCommand("exportSelection", { format: "SVG" }, "req-cumulative-svg");

    assert.equal(cumulativeRes.type, "mcp-error");
    assert.match(cumulativeRes.error, /10 MiB base64 size limit/);
    assert.deepEqual(exportedNodeIds, ["9:1", "9:2", "9:3"]);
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
