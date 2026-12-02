import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const testDir = dirname(fileURLToPath(import.meta.url));
const uiHtmlPath = join(testDir, "..", "packages", "figma-plugin", "dist", "ui.html");
const uiHtmlSource = await readFile(uiHtmlPath, "utf8");

function extractInlinedScript(html) {
  const match = html.match(/<script>\n([\s\S]*?)\n<\/script>/);
  assert.ok(match, "dist/ui.html must contain an inlined <script> block");
  return match[1];
}

const uiScriptSource = extractInlinedScript(uiHtmlSource);

class MockElement {
  constructor(id) {
    this.id = id;
    this.textContent = "";
    this.attributes = new Map();
    this.listeners = new Map();
    const classes = new Set();
    this.classList = {
      toggle(name, force) {
        if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) {
        return classes.has(name);
      },
    };
  }

  addEventListener(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
  }

  dispatch(event, eventObj = {}) {
    for (const handler of this.listeners.get(event) ?? []) {
      handler(eventObj);
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
}

class MockInputElement extends MockElement {
  constructor(id) {
    super(id);
    this.type = "password";
    this.value = "";
  }
}

function createUiHarness() {
  const elements = new Map([
    ["status", new MockElement("status")],
    ["dot", new MockElement("dot")],
    ["url", new MockElement("url")],
    ["hint", new MockElement("hint")],
    ["token", new MockInputElement("token")],
    ["toggle-token", new MockElement("toggle-token")],
    ["reconnect", new MockElement("reconnect")],
  ]);

  const postedToMain = [];
  const socketInstances = [];
  const consoleErrors = [];

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      this.closed = false;
      this.listeners = new Map();
      socketInstances.push(this);
    }

    addEventListener(event, handler) {
      const list = this.listeners.get(event) ?? [];
      list.push(handler);
      this.listeners.set(event, list);
    }

    dispatch(event, eventObj = {}) {
      for (const handler of this.listeners.get(event) ?? []) {
        handler(eventObj);
      }
    }

    close() {
      this.closed = true;
      this.readyState = MockWebSocket.CLOSED;
    }

    send() {}
  }

  const windowObj = {
    onmessage: null,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  const context = vm.createContext({
    HTMLInputElement: MockInputElement,
    WebSocket: MockWebSocket,
    window: windowObj,
    document: {
      getElementById(id) {
        return elements.get(id) ?? null;
      },
    },
    parent: {
      postMessage(message) {
        postedToMain.push(structuredClone(message));
      },
    },
    console: {
      ...console,
      error(...args) {
        consoleErrors.push(args);
      },
    },
    encodeURIComponent,
  });

  vm.runInContext(uiScriptSource, context, { filename: "figma-plugin/dist/ui.html#script" });

  return { elements, postedToMain, socketInstances, consoleErrors, windowObj };
}

describe("Figma plugin UI bundle behavior", () => {
  it("requests stored token on startup and connects without query param when empty", () => {
    const { elements, postedToMain, socketInstances, windowObj } = createUiHarness();

    assert.deepEqual(postedToMain[0], {
      pluginMessage: { type: "load-bridge-token" },
    });

    windowObj.onmessage({
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].url, "ws://localhost:8787");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");
  });

  it("appends encoded token to WebSocket URL while keeping #url free of secrets", () => {
    const { elements, socketInstances, windowObj } = createUiHarness();

    windowObj.onmessage({
      data: { pluginMessage: { type: "bridge-token-loaded", token: "secret+token/1" } },
    });

    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].url, "ws://localhost:8787?token=secret%2Btoken%2F1");
    assert.equal(elements.get("token").value, "secret+token/1");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");
  });

  it("saves updated token and reconnects cleanly when token changes or is cleared", () => {
    const { elements, postedToMain, socketInstances, windowObj } = createUiHarness();

    windowObj.onmessage({
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const tokenInput = elements.get("token");
    const reconnectButton = elements.get("reconnect");
    const toggleButton = elements.get("toggle-token");

    assert.equal(tokenInput.type, "password");
    toggleButton.dispatch("click");
    assert.equal(tokenInput.type, "text");
    assert.equal(toggleButton.getAttribute("aria-pressed"), "true");
    toggleButton.dispatch("click");
    assert.equal(tokenInput.type, "password");
    assert.equal(toggleButton.getAttribute("aria-pressed"), "false");

    tokenInput.value = "  new-token  ";
    reconnectButton.dispatch("click");

    assert.deepEqual(postedToMain[1], {
      pluginMessage: { type: "save-bridge-token", token: "new-token" },
    });
    assert.equal(socketInstances.length, 2);
    assert.equal(socketInstances[0].closed, true);
    assert.equal(socketInstances[1].url, "ws://localhost:8787?token=new-token");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");

    tokenInput.value = "";
    tokenInput.dispatch("change");

    assert.deepEqual(postedToMain[2], {
      pluginMessage: { type: "save-bridge-token", token: "" },
    });
    assert.equal(socketInstances.length, 3);
    assert.equal(socketInstances[1].closed, true);
    assert.equal(socketInstances[2].url, "ws://localhost:8787");
  });

  it("handles synchronous socket.send failures without throwing and resets UI state", () => {
    const { elements, postedToMain, socketInstances, consoleErrors, windowObj } = createUiHarness();

    windowObj.onmessage({
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);

    socket.dispatch("message", {
      data: JSON.stringify({
        id: "req-1",
        type: "command",
        command: "getFileInfo",
      }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        id: "req-2",
        type: "command",
        command: "getFileInfo",
      }),
    });
    assert.equal(postedToMain.length, 3);

    let sendAttempts = 0;
    socket.send = () => {
      sendAttempts += 1;
      throw new Error("socket send failed");
    };

    assert.doesNotThrow(() => {
      windowObj.onmessage({
        data: {
          pluginMessage: {
            type: "mcp-result",
            requestId: "req-1",
            payload: { ok: true },
          },
        },
      });
    });

    assert.equal(sendAttempts, 1);
    assert.equal(consoleErrors.length, 1);
    assert.equal(elements.get("status").textContent, "Disconnected");
    assert.equal(elements.get("dot").classList.contains("connected"), false);

    // Pending requests were cleared on send failure, so req-2 is ignored
    windowObj.onmessage({
      data: {
        pluginMessage: {
          type: "mcp-result",
          requestId: "req-2",
          payload: { ok: true },
        },
      },
    });
    assert.equal(sendAttempts, 1);
  });
});
