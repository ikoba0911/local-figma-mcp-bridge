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

function createUiHarness({ useFakeTimers = false } = {}) {
  const elements = new Map([
    ["status", new MockElement("status")],
    ["dot", new MockElement("dot")],
    ["url", new MockElement("url")],
    ["hint", new MockElement("hint")],
    ["token-warning", new MockElement("token-warning")],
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
      this.sent = [];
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

    send(data) {
      this.sent.push(data);
    }
  }

  let nowMs = 0;
  let nextTimerId = 1;
  const scheduledTimers = new Map();

  const advanceTimersBy = (ms) => {
    const targetMs = nowMs + ms;
    while (true) {
      let nextEntry;
      for (const entry of scheduledTimers.values()) {
        if (entry.runAt <= targetMs && (!nextEntry || entry.runAt < nextEntry.runAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) {
        break;
      }
      scheduledTimers.delete(nextEntry.id);
      nowMs = nextEntry.runAt;
      nextEntry.callback();
    }
    nowMs = targetMs;
  };

  const parentObj = {
    postMessage(message) {
      postedToMain.push(structuredClone(message));
    },
  };

  const windowObj = {
    parent: parentObj,
    onmessage: null,
    setTimeout: useFakeTimers
      ? (callback, delay = 0) => {
          const id = nextTimerId++;
          scheduledTimers.set(id, { id, runAt: nowMs + delay, callback });
          return id;
        }
      : globalThis.setTimeout.bind(globalThis),
    clearTimeout: useFakeTimers
      ? (id) => {
          scheduledTimers.delete(id);
        }
      : globalThis.clearTimeout.bind(globalThis),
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
    parent: parentObj,
    console: {
      ...console,
      error(...args) {
        consoleErrors.push(args);
      },
    },
    encodeURIComponent,
  });

  vm.runInContext(uiScriptSource, context, { filename: "figma-plugin/dist/ui.html#script" });

  return {
    elements,
    postedToMain,
    socketInstances,
    consoleErrors,
    windowObj,
    parentObj,
    advanceTimersBy,
  };
}

describe("Figma plugin UI bundle behavior", () => {
  it("requests stored token on startup and connects without query param when empty", () => {
    const { elements, postedToMain, socketInstances, windowObj, parentObj } = createUiHarness();

    assert.deepEqual(postedToMain[0], {
      pluginMessage: { type: "load-bridge-token" },
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].url, "ws://localhost:8787");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");
  });

  it("ignores window.onmessage events whose source is not parent", () => {
    const { elements, socketInstances, windowObj, parentObj } = createUiHarness({
      useFakeTimers: true,
    });

    for (const invalidSource of [undefined, null, windowObj, {}]) {
      windowObj.onmessage({
        source: invalidSource,
        data: { pluginMessage: { type: "bridge-token-loaded", token: "spoofed-token" } },
      });
    }

    assert.equal(socketInstances.length, 0);
    assert.equal(elements.get("token").value, "");

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "real-token" } },
    });

    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].url, "ws://localhost:8787");

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");
    assert.equal(socket.sent.length, 1);
    assert.deepEqual(JSON.parse(socket.sent[0]), {
      type: "auth",
      token: "real-token",
    });

    socket.dispatch("message", {
      data: JSON.stringify({
        id: "req-auth",
        type: "command",
        command: "getFileInfo",
      }),
    });

    for (const invalidSource of [undefined, null, windowObj, {}]) {
      windowObj.onmessage({
        source: invalidSource,
        data: {
          pluginMessage: {
            type: "mcp-result",
            requestId: "req-auth",
            payload: { spoofed: true },
          },
        },
      });
    }

    assert.equal(socket.sent.length, 1);

    windowObj.onmessage({
      source: parentObj,
      data: {
        pluginMessage: {
          type: "mcp-result",
          requestId: "req-auth",
          payload: { ok: true },
        },
      },
    });

    assert.equal(socket.sent.length, 2);
    assert.deepEqual(JSON.parse(socket.sent[1]), {
      id: "req-auth",
      type: "result",
      payload: { ok: true },
    });
  });

  it("sends initial auth message on open without ?token= in URL and ignores auth_ok", () => {
    const { elements, postedToMain, socketInstances, windowObj, parentObj } = createUiHarness();

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "secret+token/1" } },
    });

    assert.equal(socketInstances.length, 1);
    const socket = socketInstances[0];
    assert.equal(socket.url, "ws://localhost:8787");
    assert.equal(elements.get("token").value, "secret+token/1");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");
    assert.equal(socket.sent.length, 0);

    socket.readyState = 1;
    socket.dispatch("open");
    assert.equal(socket.sent.length, 1);
    assert.deepEqual(JSON.parse(socket.sent[0]), {
      type: "auth",
      token: "secret+token/1",
    });
    assert.equal(elements.get("status").textContent, "Authenticating");
    assert.equal(elements.get("dot").classList.contains("connected"), false);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), true);

    const postedBeforeAuthOk = postedToMain.length;
    socket.dispatch("message", {
      data: JSON.stringify({ type: "auth_ok" }),
    });
    assert.equal(postedToMain.length, postedBeforeAuthOk);
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);
  });

  it("saves updated token and reconnects cleanly on Reconnect or Enter", () => {
    const { elements, postedToMain, socketInstances, windowObj, parentObj } = createUiHarness();

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const tokenInput = elements.get("token");
    const reconnectButton = elements.get("reconnect");
    tokenInput.value = "  new-token  ";
    tokenInput.dispatch("input");
    tokenInput.dispatch("change");
    reconnectButton.dispatch("click");

    assert.deepEqual(postedToMain[1], {
      pluginMessage: { type: "save-bridge-token", requestId: 1, token: "new-token" },
    });
    assert.equal(postedToMain.length, 2);
    assert.equal(socketInstances.length, 2);
    assert.equal(socketInstances[0].closed, true);
    assert.equal(socketInstances[1].url, "ws://localhost:8787");
    assert.equal(elements.get("url").textContent, "ws://localhost:8787");

    socketInstances[1].readyState = 1;
    socketInstances[1].dispatch("open");
    assert.deepEqual(JSON.parse(socketInstances[1].sent[0]), {
      type: "auth",
      token: "new-token",
    });

    tokenInput.value = "";
    tokenInput.dispatch("input");
    let defaultPrevented = false;
    tokenInput.dispatch("keydown", {
      key: "Enter",
      preventDefault() {
        defaultPrevented = true;
      },
    });
    assert.equal(defaultPrevented, true);
    tokenInput.dispatch("change");

    assert.deepEqual(postedToMain[2], {
      pluginMessage: { type: "save-bridge-token", requestId: 2, token: "" },
    });
    assert.equal(postedToMain.length, 3);
    assert.equal(socketInstances.length, 3);
    assert.equal(socketInstances[1].closed, true);
    assert.equal(socketInstances[2].url, "ws://localhost:8787");

    socketInstances[2].readyState = 1;
    socketInstances[2].dispatch("open");
    assert.equal(socketInstances[2].sent.length, 0);
  });

  it("keeps a draft local when clicking Show and Hide", () => {
    const { elements, postedToMain, socketInstances, windowObj, parentObj } = createUiHarness();

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "saved-token" } },
    });

    const tokenInput = elements.get("token");
    const toggleButton = elements.get("toggle-token");
    assert.equal(tokenInput.type, "password");

    tokenInput.value = "draft";
    tokenInput.dispatch("input");
    tokenInput.dispatch("change");
    toggleButton.dispatch("click");
    assert.equal(tokenInput.type, "text");
    assert.equal(toggleButton.getAttribute("aria-pressed"), "true");
    assert.equal(tokenInput.value, "draft");

    tokenInput.value = "edited-draft";
    tokenInput.dispatch("input");
    tokenInput.dispatch("change");
    toggleButton.dispatch("click");
    assert.equal(tokenInput.type, "password");
    assert.equal(toggleButton.getAttribute("aria-pressed"), "false");
    assert.equal(tokenInput.value, "edited-draft");

    assert.equal(postedToMain.length, 1);
    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].closed, false);
  });

  for (const [operation, token] of [
    ["save", "new-token"],
    ["clear", ""],
  ]) {
    it(`keeps the ${operation} warning through reconnect and clears it after a successful retry`, () => {
      const { elements, postedToMain, socketInstances, windowObj, parentObj } = createUiHarness({
        useFakeTimers: true,
      });
      const deliver = (pluginMessage) =>
        windowObj.onmessage({ source: parentObj, data: { pluginMessage } });
      deliver({ type: "bridge-token-loaded", token: "previous-token" });

      const reconnect = elements.get("reconnect");
      const warning = elements.get("token-warning");
      const warningText = `Could not ${operation} the bridge token. Click Reconnect to retry.`;
      elements.get("token").value = token;
      reconnect.dispatch("click");
      deliver({ type: "bridge-token-persistence-result", requestId: 1, success: false });
      assert.equal(warning.textContent, warningText);

      const socket = socketInstances[1];
      socket.readyState = 1;
      socket.dispatch("open");
      if (token) {
        socket.dispatch("message", { data: JSON.stringify({ type: "auth_ok" }) });
      }
      assert.equal(elements.get("status").textContent, "Connected");
      assert.equal(warning.textContent, warningText);

      reconnect.dispatch("click");
      assert.deepEqual(postedToMain[2], {
        pluginMessage: { type: "save-bridge-token", requestId: 2, token },
      });
      assert.equal(warning.textContent, warningText);
      deliver({ type: "bridge-token-persistence-result", requestId: 2, success: true });
      assert.equal(warning.textContent, "");
      reconnect.dispatch("click");
      assert.equal(postedToMain.length, 3);
    });
  }

  it("ignores persistence results for earlier edits, even before committing a new edit", () => {
    const { elements, windowObj, parentObj } = createUiHarness({ useFakeTimers: true });
    const deliver = (pluginMessage) =>
      windowObj.onmessage({ source: parentObj, data: { pluginMessage } });
    deliver({ type: "bridge-token-loaded", token: "" });
    const input = elements.get("token");
    const warning = elements.get("token-warning");
    input.value = "first-token";
    elements.get("reconnect").dispatch("click");

    input.value = "";
    input.dispatch("input");
    deliver({ type: "bridge-token-persistence-result", requestId: 1, success: false });
    assert.equal(warning.textContent, "");
    elements.get("reconnect").dispatch("click");
    deliver({ type: "bridge-token-persistence-result", requestId: 2, success: false });
    deliver({ type: "bridge-token-persistence-result", requestId: 1, success: true });
    assert.equal(
      warning.textContent,
      "Could not clear the bridge token. Click Reconnect to retry.",
    );
  });

  for (const failure of ["send", "serialization"]) {
    it(`reconnects after a response ${failure} failure and ignores stale work`, () => {
      const {
        elements,
        postedToMain,
        socketInstances,
        consoleErrors,
        windowObj,
        parentObj,
        advanceTimersBy,
      } = createUiHarness({ useFakeTimers: true });

      const postFromMain = (pluginMessage) =>
        windowObj.onmessage({ source: parentObj, data: { pluginMessage } });
      postFromMain({ type: "bridge-token-loaded", token: "" });

      const socket = socketInstances[0];
      socket.readyState = 1;
      socket.dispatch("open");
      assert.equal(elements.get("status").textContent, "Connected");

      const receiveCommand = (id) =>
        socket.dispatch("message", {
          data: JSON.stringify({ id, type: "command", command: "getFileInfo" }),
        });
      receiveCommand("req-1");
      receiveCommand("req-2");
      assert.equal(postedToMain.length, 3);

      let payload = { ok: true };
      if (failure === "send") {
        socket.send = () => {
          throw new Error("socket send failed");
        };
      } else {
        payload = {
          toJSON() {
            throw new Error("response serialization failed");
          },
        };
      }

      postFromMain({ type: "mcp-result", requestId: "req-1", payload });
      assert.equal(socket.closed, true);
      assert.equal(consoleErrors.length, 1);
      assert.equal(elements.get("status").textContent, "Reconnecting");
      assert.equal(elements.get("dot").classList.contains("connected"), false);

      socket.dispatch("open");
      socket.dispatch("error");
      socket.dispatch("close", { code: 1008, reason: "Stale close" });
      receiveCommand("stale");
      assert.equal(postedToMain.length, 3);
      assert.equal(elements.get("status").textContent, "Reconnecting");

      advanceTimersBy(499);
      assert.equal(socketInstances.length, 1);
      advanceTimersBy(1);
      assert.equal(socketInstances.length, 2);

      const replacement = socketInstances[1];
      replacement.readyState = 1;
      replacement.dispatch("open");
      postFromMain({ type: "mcp-result", requestId: "req-2", payload: { ok: true } });
      assert.equal(replacement.sent.length, 0);
      assert.equal(elements.get("status").textContent, "Connected");
    });
  }

  it("backs off after auth send failures even if closing throws or emits no close event", () => {
    const { elements, socketInstances, consoleErrors, windowObj, parentObj, advanceTimersBy } =
      createUiHarness({ useFakeTimers: true });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "test-token" } },
    });

    const failAuth = (socket) => {
      socket.readyState = 1;
      socket.send = () => {
        throw new Error("auth send failed");
      };
      socket.dispatch("open");
      assert.equal(elements.get("status").textContent, "Reconnecting");
    };

    const first = socketInstances[0];
    let closeAttempts = 0;
    first.close = () => {
      closeAttempts += 1;
      first.dispatch("close", { code: 1008, reason: "Stale close" });
      throw new Error("socket close failed");
    };
    failAuth(first);
    assert.equal(closeAttempts, 1);
    assert.equal(consoleErrors.length, 2);

    advanceTimersBy(499);
    assert.equal(socketInstances.length, 1);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 2);

    const second = socketInstances[1];
    failAuth(second);
    assert.equal(second.closed, true);
    advanceTimersBy(999);
    assert.equal(socketInstances.length, 2);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 3);

    const replacement = socketInstances[2];
    replacement.readyState = 1;
    replacement.dispatch("open");
    assert.deepEqual(JSON.parse(replacement.sent[0]), { type: "auth", token: "test-token" });
    replacement.dispatch("message", { data: '{"type":"auth_ok"}' });
    assert.equal(elements.get("status").textContent, "Connected");
  });

  it("forwards mcp-command to main and relays mcp-result and mcp-error back over WebSocket", () => {
    const { postedToMain, socketInstances, windowObj, parentObj } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");

    socket.dispatch("message", {
      data: JSON.stringify({
        id: "cmd-1",
        type: "command",
        command: "getSelection",
        payload: { depth: 2 },
      }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        id: "cmd-2",
        type: "command",
        command: "exportSelection",
        payload: { format: "PNG", scale: 1 },
      }),
    });

    assert.deepEqual(postedToMain.slice(1), [
      {
        pluginMessage: {
          type: "mcp-command",
          requestId: "cmd-1",
          command: "getSelection",
          payload: { depth: 2 },
        },
      },
      {
        pluginMessage: {
          type: "mcp-command",
          requestId: "cmd-2",
          command: "exportSelection",
          payload: { format: "PNG", scale: 1 },
        },
      },
    ]);

    windowObj.onmessage({
      source: parentObj,
      data: {
        pluginMessage: {
          type: "mcp-result",
          requestId: "cmd-1",
          payload: { selection: [{ id: "1:2" }] },
        },
      },
    });
    windowObj.onmessage({
      source: parentObj,
      data: {
        pluginMessage: {
          type: "mcp-error",
          requestId: "cmd-2",
          error: "Nothing selected",
        },
      },
    });
    // Unknown or already-completed request IDs should be ignored.
    windowObj.onmessage({
      source: parentObj,
      data: {
        pluginMessage: {
          type: "mcp-result",
          requestId: "cmd-1",
          payload: { duplicate: true },
        },
      },
    });

    assert.equal(socket.sent.length, 2);
    assert.deepEqual(JSON.parse(socket.sent[0]), {
      id: "cmd-1",
      type: "result",
      payload: { selection: [{ id: "1:2" }] },
    });
    assert.deepEqual(JSON.parse(socket.sent[1]), {
      id: "cmd-2",
      type: "error",
      error: "Nothing selected",
    });
  });

  it("falls back to connecting after startup token timeout when main does not respond", () => {
    const { elements, socketInstances, advanceTimersBy } = createUiHarness({ useFakeTimers: true });

    assert.equal(socketInstances.length, 0);
    advanceTimersBy(149);
    assert.equal(socketInstances.length, 0);

    advanceTimersBy(1);
    assert.equal(socketInstances.length, 1);
    assert.equal(socketInstances[0].url, "ws://localhost:8787");
    assert.equal(elements.get("status").textContent, "Disconnected");
  });

  it("keeps the user's connection when Reconnect beats the startup timeout", () => {
    const { elements, socketInstances, advanceTimersBy } = createUiHarness({ useFakeTimers: true });

    advanceTimersBy(149);
    elements.get("reconnect").dispatch("click");
    assert.equal(socketInstances.length, 1);
    const socket = socketInstances[0];

    advanceTimersBy(1);
    assert.equal(socketInstances.length, 1);
    assert.equal(socket.closed, false);
    assert.equal(elements.get("status").textContent, "Reconnecting");
  });

  it("ignores the stored token after the user saves a new token", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    advanceTimersBy(150);
    const tokenInput = elements.get("token");
    tokenInput.value = "user-token";
    elements.get("reconnect").dispatch("click");
    assert.equal(socketInstances.length, 2);
    const socket = socketInstances[1];

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "stale-token" } },
    });

    assert.equal(tokenInput.value, "user-token");
    assert.equal(socketInstances.length, 2);
    assert.equal(socket.closed, false);
    socket.readyState = 1;
    socket.dispatch("open");
    assert.deepEqual(JSON.parse(socket.sent[0]), { type: "auth", token: "user-token" });
  });

  it("preserves an in-progress token edit when storage responds", () => {
    const { elements, socketInstances, windowObj, parentObj } = createUiHarness({
      useFakeTimers: true,
    });
    const tokenInput = elements.get("token");
    tokenInput.value = "draft-token";
    tokenInput.dispatch("input");

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "stored-token" } },
    });

    assert.equal(tokenInput.value, "draft-token");
    assert.equal(socketInstances.length, 0);
  });

  it("applies the first stored token after fallback and ignores duplicate responses", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });
    const loadToken = (token) =>
      windowObj.onmessage({
        source: parentObj,
        data: { pluginMessage: { type: "bridge-token-loaded", token } },
      });

    advanceTimersBy(150);
    const fallbackSocket = socketInstances[0];
    loadToken("stored-token");
    assert.equal(fallbackSocket.closed, true);
    assert.equal(socketInstances.length, 2);
    const socket = socketInstances[1];

    loadToken("duplicate-token");
    assert.equal(elements.get("token").value, "stored-token");
    assert.equal(socketInstances.length, 2);
    assert.equal(socket.closed, false);
  });

  it("handles error, close, and exponential backoff reconnect while ignoring stale sockets", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const firstSocket = socketInstances[0];
    firstSocket.readyState = 1;
    firstSocket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);

    firstSocket.dispatch("error");
    assert.equal(elements.get("status").textContent, "Disconnected");
    assert.equal(elements.get("dot").classList.contains("connected"), false);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);

    firstSocket.dispatch("close");
    assert.equal(elements.get("status").textContent, "Reconnecting");
    assert.equal(elements.get("dot").classList.contains("reconnecting"), true);

    // First reconnect fires after 500ms.
    advanceTimersBy(499);
    assert.equal(socketInstances.length, 1);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 2);
    assert.equal(elements.get("status").textContent, "Reconnecting");

    const secondSocket = socketInstances[1];
    // Stale socket events must not mutate state or schedule extra reconnects.
    firstSocket.dispatch("open");
    firstSocket.dispatch("close");
    assert.equal(elements.get("status").textContent, "Reconnecting");

    // Second reconnect backs off to 1000ms.
    secondSocket.dispatch("close");
    advanceTimersBy(999);
    assert.equal(socketInstances.length, 2);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 3);

    const thirdSocket = socketInstances[2];
    thirdSocket.readyState = 1;
    thirdSocket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);
  });

  it("waits for manual takeover after replacement, even if the stored token arrives late", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });
    advanceTimersBy(150);
    const first = socketInstances[0];
    first.readyState = 1;
    first.dispatch("open");
    first.dispatch("close", { code: 1000, reason: "Replaced by a newer plugin connection" });
    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "saved-token" } },
    });
    advanceTimersBy(60_000);
    assert.equal(socketInstances.length, 1);
    assert.equal(elements.get("status").textContent, "Disconnected");
    assert.match(elements.get("hint").textContent, /another plugin window.*Reconnect/i);

    elements.get("reconnect").dispatch("click");
    assert.equal(socketInstances.length, 2);
    const second = socketInstances[1];
    second.readyState = 1;
    second.dispatch("open");
    assert.deepEqual(JSON.parse(second.sent[0]), { type: "auth", token: "saved-token" });
    second.dispatch("message", { data: '{"type":"auth_ok"}' });
    assert.equal(elements.get("status").textContent, "Connected");

    second.dispatch("close", { code: 1000, reason: "Server restarting" });
    advanceTimersBy(500);
    assert.equal(socketInstances.length, 3);
  });

  it("stops auto-reconnect and shows auth hint on close code 1008 without flashing Connected", () => {
    const { elements, postedToMain, socketInstances, windowObj, parentObj, advanceTimersBy } =
      createUiHarness({ useFakeTimers: true });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "wrong-token" } },
    });

    const firstSocket = socketInstances[0];
    firstSocket.readyState = 1;
    firstSocket.dispatch("open");

    assert.equal(firstSocket.sent.length, 1);
    assert.deepEqual(JSON.parse(firstSocket.sent[0]), {
      type: "auth",
      token: "wrong-token",
    });
    assert.equal(elements.get("status").textContent, "Authenticating");
    assert.equal(elements.get("dot").classList.contains("connected"), false);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), true);

    firstSocket.readyState = 3;
    firstSocket.dispatch("close", { code: 1008, reason: "Invalid auth token" });

    assert.equal(elements.get("status").textContent, "Authentication failed");
    assert.equal(
      elements.get("hint").textContent,
      "Invalid auth token. Check your bridge token and click Reconnect.",
    );
    assert.equal(elements.get("dot").classList.contains("connected"), false);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);

    // Must not schedule automatic reconnects after a 1008 auth rejection.
    advanceTimersBy(60_000);
    assert.equal(socketInstances.length, 1);

    // Updating the token saves it and resumes connecting cleanly.
    const tokenInput = elements.get("token");
    tokenInput.value = "valid-token";
    elements.get("reconnect").dispatch("click");

    assert.deepEqual(postedToMain[1], {
      pluginMessage: { type: "save-bridge-token", requestId: 1, token: "valid-token" },
    });
    assert.equal(socketInstances.length, 2);
    assert.equal(elements.get("status").textContent, "Reconnecting");

    const secondSocket = socketInstances[1];
    secondSocket.readyState = 1;
    secondSocket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Authenticating");
    assert.deepEqual(JSON.parse(secondSocket.sent[0]), {
      type: "auth",
      token: "valid-token",
    });

    secondSocket.dispatch("message", {
      data: JSON.stringify({ type: "auth_ok" }),
    });
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);
  });

  it("stops auto-reconnect on close code 1008 without a token and recovers on manual Reconnect", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const firstSocket = socketInstances[0];
    firstSocket.readyState = 1;
    firstSocket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Connected");

    firstSocket.readyState = 3;
    firstSocket.dispatch("close", { code: 1008, reason: "Authentication timed out" });

    assert.equal(elements.get("status").textContent, "Authentication failed");
    assert.equal(
      elements.get("hint").textContent,
      "Authentication timed out. Check your bridge token and click Reconnect.",
    );
    assert.equal(elements.get("dot").classList.contains("connected"), false);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);

    advanceTimersBy(60_000);
    assert.equal(socketInstances.length, 1);

    const reconnectButton = elements.get("reconnect");
    reconnectButton.dispatch("click");
    assert.equal(socketInstances.length, 2);
    assert.equal(elements.get("status").textContent, "Reconnecting");

    const secondSocket = socketInstances[1];
    secondSocket.readyState = 3;
    secondSocket.dispatch("close", { code: 1008, reason: "" });
    assert.equal(
      elements.get("hint").textContent,
      "Authentication failed. Check your bridge token and click Reconnect.",
    );

    advanceTimersBy(60_000);
    assert.equal(socketInstances.length, 2);

    reconnectButton.dispatch("click");
    assert.equal(socketInstances.length, 3);
    const thirdSocket = socketInstances[2];
    thirdSocket.readyState = 1;
    thirdSocket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
  });

  it("stops auto-reconnecting on close code 1009 during authentication", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "x".repeat(4096) } },
    });

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Authenticating");

    socket.readyState = 3;
    socket.dispatch("close", { code: 1009, reason: "Auth message too large" });

    assert.equal(elements.get("status").textContent, "Authentication failed");
    assert.equal(
      elements.get("hint").textContent,
      "Auth message too large. Check your bridge token and click Reconnect.",
    );
    advanceTimersBy(60_000);
    assert.equal(socketInstances.length, 1);

    elements.get("reconnect").dispatch("click");
    assert.equal(socketInstances.length, 2);
    assert.equal(elements.get("status").textContent, "Reconnecting");
  });

  it("reconnects with backoff on close code 1009 after authentication", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "valid-token" } },
    });

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");
    socket.dispatch("message", { data: JSON.stringify({ type: "auth_ok" }) });
    assert.equal(elements.get("status").textContent, "Connected");

    socket.readyState = 3;
    socket.dispatch("close", { code: 1009, reason: "Message too large" });

    assert.equal(elements.get("status").textContent, "Reconnecting");
    advanceTimersBy(499);
    assert.equal(socketInstances.length, 1);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 2);
  });

  it("falls back to Connected for unauthenticated servers when a stale token is configured", () => {
    const { elements, socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "stale-token" } },
    });

    const socket = socketInstances[0];
    socket.readyState = 1;
    socket.dispatch("open");
    assert.equal(elements.get("status").textContent, "Authenticating");
    assert.equal(elements.get("dot").classList.contains("connected"), false);

    advanceTimersBy(249);
    assert.equal(elements.get("status").textContent, "Authenticating");

    advanceTimersBy(1);
    assert.equal(elements.get("status").textContent, "Connected");
    assert.equal(elements.get("dot").classList.contains("connected"), true);
    assert.equal(elements.get("dot").classList.contains("reconnecting"), false);
  });

  it("preserves exponential backoff when sockets disconnect immediately after open", () => {
    const { socketInstances, windowObj, parentObj, advanceTimersBy } = createUiHarness({
      useFakeTimers: true,
    });

    windowObj.onmessage({
      source: parentObj,
      data: { pluginMessage: { type: "bridge-token-loaded", token: "" } },
    });

    const firstSocket = socketInstances[0];
    firstSocket.readyState = 1;
    firstSocket.dispatch("open");
    firstSocket.readyState = 3;
    firstSocket.dispatch("close", { code: 1006 });

    advanceTimersBy(500);
    assert.equal(socketInstances.length, 2);

    // Immediate close after open must not reset backoff to 500ms.
    const secondSocket = socketInstances[1];
    secondSocket.readyState = 1;
    secondSocket.dispatch("open");
    secondSocket.readyState = 3;
    secondSocket.dispatch("close", { code: 1006 });

    advanceTimersBy(999);
    assert.equal(socketInstances.length, 2);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 3);

    // Staying open past the stability window resets backoff back to 500ms.
    const thirdSocket = socketInstances[2];
    thirdSocket.readyState = 1;
    thirdSocket.dispatch("open");
    advanceTimersBy(1000);
    thirdSocket.readyState = 3;
    thirdSocket.dispatch("close", { code: 1006 });

    advanceTimersBy(499);
    assert.equal(socketInstances.length, 3);
    advanceTimersBy(1);
    assert.equal(socketInstances.length, 4);
  });
});
