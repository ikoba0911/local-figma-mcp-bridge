import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const testDir = dirname(fileURLToPath(import.meta.url));
const serverEntryPath = join(testDir, "..", "packages", "mcp-server", "dist", "index.js");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close(() => reject(new Error("Failed to allocate an ephemeral TCP port.")));
        return;
      }
      const { port } = address;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectPluginSocket(url, wsOptions = undefined, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const socket = await new Promise((resolve, reject) => {
        const ws = new WebSocket(url, wsOptions);
        const onOpen = () => {
          ws.off("error", onError);
          resolve(ws);
        };
        const onError = (err) => {
          ws.off("open", onOpen);
          reject(err);
        };
        ws.once("open", onOpen);
        ws.once("error", onError);
      });
      return socket;
    } catch (error) {
      lastError = error;
      await wait(50);
    }
  }

  throw lastError ?? new Error(`Timed out connecting to ${url}`);
}

function expectWebSocketRejection(url, wsOptions = undefined) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, wsOptions);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      finish({ statusCode: res.statusCode });
    });
    ws.once("open", () => {
      ws.terminate();
      if (!settled) {
        settled = true;
        reject(new Error(`Expected WebSocket connection to ${url} to be rejected, but it opened.`));
      }
    });
    ws.once("error", (err) => {
      finish({ error: err });
    });
  });
}

function connectSilentWebSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const key = Buffer.from("0123456789abcdef").toString("base64");
    let buffer = "";

    const cleanup = () => {
      socket.off("error", onError);
      socket.off("data", onData);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("latin1");
      if (buffer.includes("\r\n\r\n")) {
        cleanup();
        if (!buffer.startsWith("HTTP/1.1 101 ")) {
          socket.destroy();
          reject(new Error(`Expected 101 Switching Protocols, got: ${buffer.split("\r\n")[0]}`));
          return;
        }
        resolve(socket);
      }
    };

    socket.on("error", onError);
    socket.on("data", onData);
    socket.on("connect", () => {
      socket.write(
        [
          "GET / HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
  });
}

function spawnServerProcess(envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [serverEntryPath], {
      env: {
        ...process.env,
        ...envOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    });

    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

class McpServerHarness {
  constructor(child, port) {
    this.child = child;
    this.port = port;
    this.wsUrl = `ws://127.0.0.1:${port}`;
    this.nextId = 1;
    this.buffer = "";
    this.pending = new Map();
    this.stderr = "";
    this.sockets = new Set();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, "");
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (!line.trim()) continue;

        const message = JSON.parse(line);
        if (message.id !== undefined && this.pending.has(message.id)) {
          const { resolve, timer } = this.pending.get(message.id);
          clearTimeout(timer);
          this.pending.delete(message.id);
          resolve(message);
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    child.on("exit", (code, signal) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `MCP server exited before responding to request ${id} (code=${code}, signal=${signal}). stderr: ${this.stderr}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  static async start(envOverrides = {}) {
    const port = await getFreePort();
    const child = spawn(process.execPath, [serverEntryPath], {
      env: {
        ...process.env,
        FIGMA_BRIDGE_HOST: "127.0.0.1",
        FIGMA_BRIDGE_PORT: String(port),
        FIGMA_BRIDGE_TOKEN: undefined,
        ...envOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const harness = new McpServerHarness(child, port);
    let initResponse;
    try {
      initResponse = await harness.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "baseline-test-client", version: "0.1.0" },
      });
      assert.ok(
        initResponse.result,
        `Expected initialize result, got: ${JSON.stringify(initResponse)}`,
      );
    } catch (error) {
      await harness.close();
      throw error;
    }
    harness.notify("notifications/initialized");
    harness.initResult = initResponse.result;
    return harness;
  }

  request(method, params, timeoutMs = 5000) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response to ${method} (id=${id}).`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    const payload = { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async callTool(name, args = {}) {
    return this.request("tools/call", { name, arguments: args });
  }

  async connectPlugin(urlSuffix = "", wsOptions = undefined) {
    const ws = await connectPluginSocket(`${this.wsUrl}${urlSuffix}`, wsOptions);
    this.sockets.add(ws);
    ws.on("close", () => this.sockets.delete(ws));
    return ws;
  }

  async close() {
    for (const ws of this.sockets) {
      ws.terminate();
    }
    this.sockets.clear();

    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise((resolve) => this.child.once("exit", resolve));
      this.child.kill("SIGTERM");
      await Promise.race([
        exited,
        wait(2000).then(() => {
          if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill("SIGKILL");
          }
        }),
      ]);
    }
  }
}

function parseToolJson(response) {
  assert.ok(response.result, `Expected tool result, got: ${JSON.stringify(response)}`);
  assert.notEqual(
    response.result.isError,
    true,
    `Unexpected tool error: ${JSON.stringify(response.result)}`,
  );
  return JSON.parse(response.result.content[0].text);
}

describe("MCP server WebSocket bridge integration", () => {
  const activeHarnesses = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      await activeHarnesses.pop().close();
    }
  });

  async function startServer(envOverrides = {}) {
    const harness = await McpServerHarness.start(envOverrides);
    activeHarnesses.push(harness);
    return harness;
  }

  it("initializes and exposes the expected Figma bridge tools", async () => {
    const server = await startServer();

    assert.equal(server.initResult.serverInfo?.name, "local-figma-mcp-bridge");

    const listResponse = await server.request("tools/list");
    const toolNames = listResponse.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(toolNames, [
      "figma_export_selection",
      "figma_file_info",
      "figma_get_selection",
      "figma_status",
    ]);
  });

  it("tracks plugin WebSocket connection status in figma_status and rejects commands while disconnected", async () => {
    const server = await startServer();

    const initialStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(initialStatus.websocket, server.wsUrl);
    assert.equal(initialStatus.connected, false);
    assert.equal(initialStatus.lastPluginSeenAt, undefined);

    const disconnectedCall = await server.callTool("figma_file_info");
    assert.equal(disconnectedCall.result?.isError, true);
    assert.match(disconnectedCall.result.content[0].text, /not connected/i);

    const plugin = await server.connectPlugin();
    const connectedStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(connectedStatus.connected, true);
    assert.equal(typeof connectedStatus.lastPluginSeenAt, "string");
    assert.ok(!Number.isNaN(Date.parse(connectedStatus.lastPluginSeenAt)));

    const closed = new Promise((resolve) => plugin.once("close", resolve));
    plugin.close();
    await closed;
    await wait(50);

    const afterDisconnectStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(afterDisconnectStatus.connected, false);
    assert.equal(afterDisconnectStatus.lastPluginSeenAt, connectedStatus.lastPluginSeenAt);
  });

  it("forwards figma_file_info to the connected plugin and returns the payload", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    plugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      assert.equal(request.type, "command");
      assert.equal(request.command, "fileInfo");
      assert.equal(request.payload, undefined);
      plugin.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: {
            fileName: "Design System",
            currentPage: { id: "0:1", name: "Components" },
          },
        }),
      );
    });

    const response = await server.callTool("figma_file_info");
    assert.deepEqual(parseToolJson(response), {
      fileName: "Design System",
      currentPage: { id: "0:1", name: "Components" },
    });
  });

  it("supersedes an older plugin connection, rejects its pending requests, and serves the replacement", async () => {
    const server = await startServer();
    const firstPlugin = await server.connectPlugin();

    let firstCommandReceived;
    const waitForFirstCommand = new Promise((resolve) => {
      firstCommandReceived = resolve;
    });
    firstPlugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      firstCommandReceived(request);
    });

    const firstClosed = new Promise((resolve) => {
      firstPlugin.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });

    const inFlightCall = server.callTool("figma_file_info");
    await waitForFirstCommand;

    const secondPlugin = await server.connectPlugin();
    const [closeDetails, rejectedResponse] = await Promise.all([firstClosed, inFlightCall]);

    assert.equal(closeDetails.code, 1000);
    assert.equal(closeDetails.reason, "Replaced by a newer plugin connection");
    assert.equal(rejectedResponse.result?.isError, true);
    assert.match(rejectedResponse.result.content[0].text, /replaced by a new connection/i);

    secondPlugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      secondPlugin.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: { fileName: "Replacement File" },
        }),
      );
    });

    const replacementResponse = await server.callTool("figma_file_info");
    assert.deepEqual(parseToolJson(replacementResponse), { fileName: "Replacement File" });

    const status = parseToolJson(await server.callTool("figma_status"));
    assert.equal(status.connected, true);
  });

  it("terminates a superseded peer that ignores the close handshake", async () => {
    const server = await startServer();
    const silent = await connectSilentWebSocket(server.port);
    try {
      const closed = once(silent, "close", { signal: AbortSignal.timeout(3000) });
      await Promise.all([closed, server.connectPlugin()]);
    } finally {
      silent.destroy();
    }
  });

  it("serves the replacement when the old peer sends a late result", async () => {
    const server = await startServer();
    const old = await server.connectPlugin();
    old.pause();
    try {
      const active = await server.connectPlugin();
      const command = once(active, "message");
      const response = server.callTool("figma_file_info");
      const [raw] = await command;
      const { id } = JSON.parse(raw.toString());
      old.send(JSON.stringify({ id, type: "result", payload: { fileName: "Old" } }));
      const closed = once(old, "close", { signal: AbortSignal.timeout(3000) });
      old.resume();
      await closed;
      active.send(JSON.stringify({ id, type: "result", payload: { fileName: "Active" } }));
      assert.deepEqual(parseToolJson(await response), { fileName: "Active" });
    } finally {
      old.resume();
    }
  });

  it("rejects in-flight requests with close details when the plugin disconnects mid-flight", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    let commandReceived;
    const waitForCommand = new Promise((resolve) => {
      commandReceived = resolve;
    });
    plugin.once("message", (raw) => {
      commandReceived(JSON.parse(raw.toString()));
    });

    const inFlightCall = server.callTool("figma_get_selection", { depth: 1 });
    await waitForCommand;

    plugin.close(4001, "plugin-unloaded");

    const response = await inFlightCall;
    assert.equal(response.result?.isError, true);
    assert.match(
      response.result.content[0].text,
      /disconnected before responding \(code 4001 \(plugin-unloaded\)\)/i,
    );

    const status = parseToolJson(await server.callTool("figma_status"));
    assert.equal(status.connected, false);
  });

  it("correlates concurrent out-of-order bridge responses and applies tool defaults", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    const receivedCommands = [];
    let resolveBothReceived;
    const bothReceived = new Promise((resolve) => {
      resolveBothReceived = resolve;
    });

    plugin.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      receivedCommands.push(request);
      if (receivedCommands.length === 2) {
        resolveBothReceived();
      }
    });

    const selectionCall = server.callTool("figma_get_selection", {});
    const exportCall = server.callTool("figma_export_selection", { format: "PNG", scale: 2 });

    await bothReceived;

    const firstReq = receivedCommands[0];
    const secondReq = receivedCommands[1];
    assert.equal(firstReq.type, "command");
    assert.equal(firstReq.command, "getSelection");
    assert.deepEqual(firstReq.payload, { depth: 2 });
    assert.equal(secondReq.type, "command");
    assert.equal(secondReq.command, "exportSelection");
    assert.deepEqual(secondReq.payload, { format: "PNG", scale: 2 });

    // Reply out of order (second request before first) to verify ID-based correlation
    plugin.send(
      JSON.stringify({
        id: secondReq.id,
        type: "result",
        payload: { exports: [{ id: "1:2", format: "PNG", base64: "iVBORw==" }] },
      }),
    );
    plugin.send(
      JSON.stringify({
        id: firstReq.id,
        type: "result",
        payload: { rootName: "Product UI", selection: [{ id: "1:2", name: "Header" }] },
      }),
    );

    const [selectionRes, exportRes] = await Promise.all([selectionCall, exportCall]);
    assert.deepEqual(parseToolJson(selectionRes), {
      rootName: "Product UI",
      selection: [{ id: "1:2", name: "Header" }],
    });
    assert.deepEqual(parseToolJson(exportRes), {
      exports: [{ id: "1:2", format: "PNG", base64: "iVBORw==" }],
    });
  });

  it("ignores malformed or unknown plugin frames and surfaces plugin error responses", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    plugin.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      // Send malformed JSON and an unknown response ID before the real error response
      plugin.send("{not-valid-json");
      plugin.send(JSON.stringify({ id: "non-existent-id", type: "result", payload: { ok: true } }));
      plugin.send(
        JSON.stringify({
          id: request.id,
          type: "error",
          error: "Select at least one node in Figma before exporting.",
        }),
      );
    });

    const response = await server.callTool("figma_export_selection", {});
    assert.equal(response.result?.isError, true);
    assert.match(response.result.content[0].text, /Select at least one node/);
  });

  it("ignores binary plugin responses and accepts the subsequent text response", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    plugin.once("message", (raw) => {
      const { id } = JSON.parse(raw.toString());
      plugin.send(JSON.stringify({ id, type: "result", payload: "binary" }), { binary: true });
      plugin.send(JSON.stringify({ id, type: "result", payload: "text" }));
    });

    const response = await server.callTool("figma_get_selection", {});
    assert.deepEqual(response.result?.content, [{ type: "text", text: "text" }]);
  });

  it("returns valid MCP text when the plugin omits the result payload", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    plugin.once("message", (raw) => {
      const { id } = JSON.parse(raw.toString());
      plugin.send(JSON.stringify({ id, type: "result" }));
    });

    const response = await server.callTool("figma_get_selection", {});
    assert.deepEqual(response.result?.content, [{ type: "text", text: "null" }]);
  });

  it("uses the fallback for missing, empty, or non-string plugin errors", async () => {
    const server = await startServer();
    const plugin = await server.connectPlugin();

    for (const error of [undefined, "", 123, { detail: "unexpected object" }]) {
      plugin.once("message", (raw) => {
        const { id } = JSON.parse(raw.toString());
        plugin.send(JSON.stringify({ id, type: "error", error }));
      });

      const response = await server.callTool("figma_get_selection", {});
      assert.equal(response.result?.isError, true);
      assert.equal(response.result.content[0].text, "Figma plugin returned an error.");
    }
  });

  it("rejects invalid tool arguments via schema validation", async () => {
    const server = await startServer();

    const invalidDepth = await server.callTool("figma_get_selection", { depth: 99 });
    assert.ok(
      invalidDepth.error || invalidDepth.result?.isError,
      "Out-of-range depth must fail validation",
    );

    const invalidFormat = await server.callTool("figma_export_selection", { format: "JPEG" });
    assert.ok(
      invalidFormat.error || invalidFormat.result?.isError,
      "Unsupported format must fail validation",
    );
  });

  it("keeps healthy plugin connections alive via WebSocket ping/pong and refreshes lastPluginSeenAt", async () => {
    const server = await startServer({ FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS: "80" });
    const plugin = await server.connectPlugin();

    const initialStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(initialStatus.connected, true);

    let pingCount = 0;
    let resolveEnoughPings;
    const enoughPings = new Promise((resolve) => {
      resolveEnoughPings = resolve;
    });
    plugin.on("ping", () => {
      pingCount += 1;
      if (pingCount >= 2) {
        resolveEnoughPings();
      }
    });

    await Promise.race([
      enoughPings,
      wait(2000).then(() => {
        throw new Error(`Expected at least 2 WebSocket pings, got ${pingCount}`);
      }),
    ]);
    // Allow the server's pong handler to update lastPluginSeenAt before querying status.
    await wait(20);

    const afterHeartbeatStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(afterHeartbeatStatus.connected, true);
    assert.ok(
      Date.parse(afterHeartbeatStatus.lastPluginSeenAt) >
        Date.parse(initialStatus.lastPluginSeenAt),
      `Expected lastPluginSeenAt (${afterHeartbeatStatus.lastPluginSeenAt}) to advance past ${initialStatus.lastPluginSeenAt}`,
    );

    plugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      plugin.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: { fileName: "Heartbeat Test" },
        }),
      );
    });

    const fileInfo = parseToolJson(await server.callTool("figma_file_info"));
    assert.deepEqual(fileInfo, { fileName: "Heartbeat Test" });
  });

  it("terminates unresponsive plugin sockets on missed pong, rejects pending requests, and updates figma_status", async () => {
    const server = await startServer({ FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS: "80" });
    const silentSocket = await connectSilentWebSocket(server.port);

    try {
      await wait(20);
      const connectedStatus = parseToolJson(await server.callTool("figma_status"));
      assert.equal(connectedStatus.connected, true);

      const socketClosed = new Promise((resolve) => {
        silentSocket.once("close", resolve);
      });

      const pendingCall = server.callTool("figma_file_info");
      const [fileInfoRes] = await Promise.all([
        pendingCall,
        Promise.race([
          socketClosed,
          wait(2000).then(() => {
            throw new Error("Timed out waiting for unresponsive socket to be terminated");
          }),
        ]),
      ]);

      assert.equal(fileInfoRes.result?.isError, true);
      assert.match(fileInfoRes.result.content[0].text, /heartbeat timed out/i);

      const afterTimeoutStatus = parseToolJson(await server.callTool("figma_status"));
      assert.equal(afterTimeoutStatus.connected, false);
    } finally {
      silentSocket.destroy();
    }
  });
});

describe("MCP server WebSocket security guards", () => {
  const activeHarnesses = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      await activeHarnesses.pop().close();
    }
  });

  async function startServer(envOverrides = {}) {
    const harness = await McpServerHarness.start(envOverrides);
    activeHarnesses.push(harness);
    return harness;
  }

  it("rejects web Origins and allows Origin: null or absent Origin", async () => {
    const server = await startServer();

    for (const disallowedOrigin of [
      "http://evil.example",
      "https://evil.example",
      "chrome-extension://abcdefghijklmnop",
    ]) {
      const rejection = await expectWebSocketRejection(server.wsUrl, {
        headers: { Origin: disallowedOrigin },
      });
      assert.equal(rejection.statusCode, 403, `Expected 403 for Origin ${disallowedOrigin}`);
    }

    const nullOriginSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    assert.equal(nullOriginSocket.readyState, WebSocket.OPEN);
    nullOriginSocket.close();

    const noOriginSocket = await server.connectPlugin();
    assert.equal(noOriginSocket.readyState, WebSocket.OPEN);
    noOriginSocket.close();
  });

  it("authenticates via initial auth message and rejects invalid, non-auth, or timed-out connections", async () => {
    const token = "super-secret-bridge-token-123";
    const server = await startServer({
      FIGMA_BRIDGE_TOKEN: token,
      FIGMA_BRIDGE_AUTH_TIMEOUT_MS: "100",
    });

    const waitForClose = (ws) =>
      new Promise((resolve) => {
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });

    // 1. Valid initial auth message succeeds, returns auth_ok, and serves commands.
    const validSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    const unauthStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(unauthStatus.connected, false);

    const authOkPromise = new Promise((resolve) => {
      validSocket.once("message", (raw) => resolve(JSON.parse(raw.toString())));
    });
    validSocket.send(JSON.stringify({ type: "auth", token }));
    const authOk = await authOkPromise;
    assert.deepEqual(authOk, { type: "auth_ok" });

    const authedStatus = parseToolJson(await server.callTool("figma_status"));
    assert.equal(authedStatus.connected, true);

    // 2. Unauthenticated socket does NOT supersede active authenticated pluginSocket.
    const badTokenSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    const badTokenClosed = waitForClose(badTokenSocket);
    badTokenSocket.send(JSON.stringify({ type: "auth", token: "wrong-token" }));
    assert.equal((await badTokenClosed).code, 1008);

    const nonAuthSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    const nonAuthClosed = waitForClose(nonAuthSocket);
    nonAuthSocket.send(JSON.stringify({ id: "1", type: "result", payload: {} }));
    assert.equal((await nonAuthClosed).code, 1008);

    const malformedSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    const malformedClosed = waitForClose(malformedSocket);
    malformedSocket.send("{not-json");
    assert.equal((await malformedClosed).code, 1008);

    const silentSocket = await server.connectPlugin("", { headers: { Origin: "null" } });
    const silentClosed = waitForClose(silentSocket);
    assert.equal((await silentClosed).code, 1008);

    // Active authenticated socket is still connected and handles commands.
    validSocket.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      validSocket.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: { fileName: "Authed File" },
        }),
      );
    });
    const fileInfo = parseToolJson(await server.callTool("figma_file_info"));
    assert.deepEqual(fileInfo, { fileName: "Authed File" });

    validSocket.close();
  });

  it("terminates a rejected peer that ignores the close handshake and keeps serving the plugin", async () => {
    const token = "test-bridge-token";
    const server = await startServer({
      FIGMA_BRIDGE_TOKEN: token,
      FIGMA_BRIDGE_AUTH_TIMEOUT_MS: "200",
    });
    const active = await server.connectPlugin();
    const authenticated = once(active, "message");
    active.send(JSON.stringify({ type: "auth", token }));
    const [reply] = await authenticated;
    assert.deepEqual(JSON.parse(reply.toString()), { type: "auth_ok" });

    const silent = await connectSilentWebSocket(server.port);
    try {
      await once(silent, "close", { signal: AbortSignal.timeout(3000) });
      assert.match(server.stderr, /authentication timed out/i);
      active.once("message", (raw) => {
        const { id } = JSON.parse(raw.toString());
        active.send(JSON.stringify({ id, type: "result", payload: { fileName: "Still active" } }));
      });
      assert.deepEqual(parseToolJson(await server.callTool("figma_file_info")), {
        fileName: "Still active",
      });
    } finally {
      silent.destroy();
    }
  });

  it("rejects oversized pre-auth frames without disrupting an active authenticated plugin", async () => {
    const token = "super-secret-bridge-token-123";
    const server = await startServer({ FIGMA_BRIDGE_TOKEN: token });

    const waitForClose = (ws) =>
      new Promise((resolve) => {
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });

    const activePlugin = await server.connectPlugin("", { headers: { Origin: "null" } });
    const authOkPromise = new Promise((resolve) => {
      activePlugin.once("message", (raw) => resolve(JSON.parse(raw.toString())));
    });
    activePlugin.send(JSON.stringify({ type: "auth", token }));
    assert.deepEqual(await authOkPromise, { type: "auth_ok" });

    const oversizedAscii = await server.connectPlugin("", { headers: { Origin: "null" } });
    const oversizedAsciiClosed = waitForClose(oversizedAscii);
    oversizedAscii.send(JSON.stringify({ type: "auth", token, padding: "a".repeat(4096) }));
    const asciiClose = await oversizedAsciiClosed;
    assert.equal(asciiClose.code, 1009);
    assert.equal(asciiClose.reason, "Auth message too large");

    // 1400 multi-byte UTF-8 characters = 4200 bytes (> 4096 byte limit, even though length < 4096).
    const oversizedUtf8 = await server.connectPlugin("", { headers: { Origin: "null" } });
    const oversizedUtf8Closed = waitForClose(oversizedUtf8);
    oversizedUtf8.send("あ".repeat(1400));
    assert.equal((await oversizedUtf8Closed).code, 1009);

    assert.match(server.stderr, /pre-auth frame size \d+ bytes exceeds 4096 byte limit/i);

    // Active authenticated plugin continues working and can still send payloads larger than 4 KiB.
    const largeValue = "x".repeat(8192);
    activePlugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      activePlugin.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: { fileName: "Still Active", largeValue },
        }),
      );
    });
    const fileInfo = parseToolJson(await server.callTool("figma_file_info"));
    assert.deepEqual(fileInfo, { fileName: "Still Active", largeValue });

    activePlugin.close();
  });

  for (const rejectionPath of ["invalid credentials", "authentication timeout"]) {
    it(`holds slots after ${rejectionPath} until socket teardown completes`, async () => {
      const server = await startServer({
        FIGMA_BRIDGE_TOKEN: "test-bridge-token",
        FIGMA_BRIDGE_AUTH_TIMEOUT_MS: rejectionPath === "authentication timeout" ? "120" : "60000",
        NODE_OPTIONS: `--require "${join(testDir, "fixtures", "hold-auth-close.cjs")}"`,
      });
      const peers = [];
      for (let i = 0; i < 4; i += 1) peers.push(await server.connectPlugin());
      if (rejectionPath === "invalid credentials") {
        for (const peer of peers) peer.send(JSON.stringify({ type: "auth", token: "invalid" }));
      }

      const signal = AbortSignal.timeout(10000);
      while (!server.stderr.includes("Four policy closes held")) {
        signal.throwIfAborted();
        await wait(5);
      }
      const rejection = await expectWebSocketRejection(server.wsUrl);
      assert.equal(rejection.statusCode, 429);

      await Promise.all(
        peers.map((peer) => {
          const closed = once(peer, "close", { signal });
          peer.terminate();
          return closed;
        }),
      );
      await server.connectPlugin();
    });
  }

  it("caps concurrent pending unauthenticated connections and frees slots on close, auth, or timeout", async () => {
    const token = "super-secret-bridge-token-123";
    const server = await startServer({
      FIGMA_BRIDGE_TOKEN: token,
      FIGMA_BRIDGE_AUTH_TIMEOUT_MS: "2000",
    });

    const authenticate = async (ws) => {
      const authOkPromise = new Promise((resolve) => {
        ws.once("message", (raw) => resolve(JSON.parse(raw.toString())));
      });
      ws.send(JSON.stringify({ type: "auth", token }));
      assert.deepEqual(await authOkPromise, { type: "auth_ok" });
    };

    // An authenticated plugin socket does not consume a pending-auth slot.
    const activePlugin = await server.connectPlugin("", { headers: { Origin: "null" } });
    await authenticate(activePlugin);

    const pendingSockets = [];
    for (let i = 0; i < 4; i += 1) {
      pendingSockets.push(await server.connectPlugin("", { headers: { Origin: "null" } }));
    }

    const fifthRejection = await expectWebSocketRejection(server.wsUrl, {
      headers: { Origin: "null" },
    });
    assert.equal(fifthRejection.statusCode, 429);
    assert.match(server.stderr, /pending authentication limit \(4\) reached/i);

    // Active authenticated plugin remains healthy while pending slots are full.
    activePlugin.once("message", (raw) => {
      const request = JSON.parse(raw.toString());
      activePlugin.send(
        JSON.stringify({
          id: request.id,
          type: "result",
          payload: { fileName: "Active During Flood" },
        }),
      );
    });
    assert.deepEqual(parseToolJson(await server.callTool("figma_file_info")), {
      fileName: "Active During Flood",
    });

    // Closing a pending socket frees its slot.
    const firstClosed = new Promise((resolve) => pendingSockets[0].once("close", resolve));
    pendingSockets[0].close();
    await firstClosed;
    await wait(20);

    const replacementPending = await server.connectPlugin("", { headers: { Origin: "null" } });
    pendingSockets[0] = replacementPending;

    const fullAgain = await expectWebSocketRejection(server.wsUrl, {
      headers: { Origin: "null" },
    });
    assert.equal(fullAgain.statusCode, 429);

    // Authenticating a pending socket frees its slot for another connection.
    await authenticate(pendingSockets[1]);
    const freedByAuth = await server.connectPlugin("", { headers: { Origin: "null" } });
    assert.equal(freedByAuth.readyState, WebSocket.OPEN);

    // Auth timeout also frees pending slots.
    const shortTimeoutServer = await startServer({
      FIGMA_BRIDGE_TOKEN: token,
      FIGMA_BRIDGE_AUTH_TIMEOUT_MS: "120",
    });

    const timedOutCloses = [];
    for (let i = 0; i < 4; i += 1) {
      const ws = await shortTimeoutServer.connectPlugin("", { headers: { Origin: "null" } });
      timedOutCloses.push(
        new Promise((resolve) => {
          ws.once("close", (code) => resolve(code));
        }),
      );
    }

    const rejectedBeforeTimeout = await expectWebSocketRejection(shortTimeoutServer.wsUrl, {
      headers: { Origin: "null" },
    });
    assert.equal(rejectedBeforeTimeout.statusCode, 429);

    const closeCodes = await Promise.all(timedOutCloses);
    assert.deepEqual(closeCodes, [1008, 1008, 1008, 1008]);

    const postTimeoutPlugin = await shortTimeoutServer.connectPlugin("", {
      headers: { Origin: "null" },
    });
    await authenticate(postTimeoutPlugin);
    const status = parseToolJson(await shortTimeoutServer.callTool("figma_status"));
    assert.equal(status.connected, true);
  });

  it("supports deprecated ?token= query parameter for backward compatibility with stderr warning", async () => {
    const token = "super-secret-bridge-token-123";
    const server = await startServer({ FIGMA_BRIDGE_TOKEN: token });

    const wrongLengthToken = await expectWebSocketRejection(`${server.wsUrl}?token=short`);
    assert.equal(wrongLengthToken.statusCode, 401);

    const wrongSameLengthToken = await expectWebSocketRejection(
      `${server.wsUrl}?token=${"x".repeat(token.length)}`,
    );
    assert.equal(wrongSameLengthToken.statusCode, 401);

    const validSocket = await server.connectPlugin(`?token=${encodeURIComponent(token)}`, {
      headers: { Origin: "null" },
    });
    assert.equal(validSocket.readyState, WebSocket.OPEN);

    const status = parseToolJson(await server.callTool("figma_status"));
    assert.equal(status.connected, true);
    assert.match(server.stderr, /DEPRECATION WARNING/i);
    assert.match(server.stderr, /\?token=/);
    validSocket.close();
  });

  it("fails fast when the WebSocket bridge port is already in use", async (t) => {
    const listener = net.createServer();
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    const token = "occupied-port-test-token";

    const result = await spawnServerProcess({
      FIGMA_BRIDGE_HOST: "127.0.0.1",
      FIGMA_BRIDGE_PORT: String(port),
      FIGMA_BRIDGE_TOKEN: token,
    });

    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /WebSocket.*EADDRINUSE/);
    assert.ok(result.stderr.includes(`127.0.0.1:${port}`));
    assert.ok(!result.stderr.includes(token));
  });

  it("fails fast when FIGMA_BRIDGE_TOKEN is set to an empty string", async () => {
    const port = await getFreePort();
    const result = await spawnServerProcess({
      FIGMA_BRIDGE_HOST: "127.0.0.1",
      FIGMA_BRIDGE_PORT: String(port),
      FIGMA_BRIDGE_TOKEN: "",
    });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /FIGMA_BRIDGE_TOKEN/i);
  });

  const tokenMarker = "test-bridge-token-marker";
  for (const [caseName, token] of [
    ["whitespace only", " \t\n"],
    ["leading whitespace", ` ${tokenMarker}`],
    ["trailing whitespace", `${tokenMarker}\n`],
  ]) {
    it(`fails fast when FIGMA_BRIDGE_TOKEN has ${caseName}`, async () => {
      const port = await getFreePort();
      const result = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: "127.0.0.1",
        FIGMA_BRIDGE_PORT: String(port),
        FIGMA_BRIDGE_TOKEN: token,
      });

      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /FIGMA_BRIDGE_TOKEN.*whitespace/);
      assert.ok(!result.stderr.includes(token));
      assert.ok(!result.stderr.includes(tokenMarker));
    });
  }

  for (const [caseName, suffix] of [
    ["multibyte characters", "界".repeat(1400)],
    ["JSON escapes", '"'.repeat(2100)],
  ]) {
    it(`fails fast when FIGMA_BRIDGE_TOKEN exceeds the auth limit with ${caseName}`, async () => {
      const token = tokenMarker + suffix;
      const result = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: "127.0.0.1",
        FIGMA_BRIDGE_PORT: String(await getFreePort()),
        FIGMA_BRIDGE_TOKEN: token,
      });

      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /FIGMA_BRIDGE_TOKEN.*auth message.*4096 bytes/);
      assert.ok(!result.stderr.includes(tokenMarker));
    });
  }

  it("authenticates with a serialized token at the pre-auth byte limit", async () => {
    const emptyAuth = JSON.stringify({ type: "auth", token: "" });
    const token = "x".repeat(4096 - Buffer.byteLength(emptyAuth, "utf8"));
    const server = await startServer({ FIGMA_BRIDGE_TOKEN: token });
    const socket = await server.connectPlugin();
    const authOk = new Promise((resolve) => {
      socket.once("message", (raw) => resolve(JSON.parse(raw.toString())));
    });

    socket.send(JSON.stringify({ type: "auth", token }));
    assert.deepEqual(await authOk, { type: "auth_ok" });
  });

  it("refuses non-loopback binding without explicit opt-in, even with a valid token", async () => {
    const refused = await spawnServerProcess({
      FIGMA_BRIDGE_HOST: "0.0.0.0",
      FIGMA_BRIDGE_PORT: String(await getFreePort()),
      FIGMA_BRIDGE_ALLOW_NON_LOOPBACK: undefined,
      FIGMA_BRIDGE_TOKEN: tokenMarker,
    });

    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /non-loopback/i);
    assert.match(refused.stderr, /FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1/);
    assert.ok(!refused.stderr.includes(tokenMarker));
  });

  for (const [caseName, token, diagnostic] of [
    ["missing", undefined, /Non-loopback binding requires FIGMA_BRIDGE_TOKEN/],
    ["empty", "", /FIGMA_BRIDGE_TOKEN is set but empty/],
    ["padded", ` ${tokenMarker}`, /FIGMA_BRIDGE_TOKEN.*whitespace/],
    ["oversized", tokenMarker.repeat(200), /FIGMA_BRIDGE_TOKEN.*4096 bytes/],
  ]) {
    it(`refuses opted-in non-loopback binding with a ${caseName} token`, async (t) => {
      const listener = net.createServer();
      t.after(() => new Promise((resolve) => listener.close(resolve)));
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");

      const refused = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: "0.0.0.0",
        FIGMA_BRIDGE_PORT: String(listener.address().port),
        FIGMA_BRIDGE_ALLOW_NON_LOOPBACK: "1",
        FIGMA_BRIDGE_TOKEN: token,
      });

      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, "");
      assert.match(refused.stderr, diagnostic);
      assert.doesNotMatch(refused.stderr, /WARNING:|EADDRINUSE/);
      assert.ok(!refused.stderr.includes(tokenMarker));
    });
  }

  it("starts an opted-in non-loopback listener and authenticates with a valid token", async () => {
    const optedIn = await startServer({
      FIGMA_BRIDGE_HOST: "0.0.0.0",
      FIGMA_BRIDGE_ALLOW_NON_LOOPBACK: "1",
      FIGMA_BRIDGE_TOKEN: tokenMarker,
    });
    assert.match(optedIn.stderr, /WARNING:/);
    assert.match(optedIn.stderr, /FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1/);
    assert.ok(!optedIn.stderr.includes(tokenMarker));

    const socket = await optedIn.connectPlugin();
    const pendingStatus = parseToolJson(await optedIn.callTool("figma_status"));
    assert.equal(pendingStatus.connected, false);
    const authenticated = once(socket, "message");
    socket.send(JSON.stringify({ type: "auth", token: tokenMarker }));
    const [message] = await authenticated;
    assert.deepEqual(JSON.parse(message.toString()), { type: "auth_ok" });
    const status = parseToolJson(await optedIn.callTool("figma_status"));
    assert.equal(status.connected, true);
  });

  it("normalizes FIGMA_BRIDGE_HOST and formats IPv6 ::1 URLs with brackets in figma_status", async () => {
    for (const rawHost of ["::1", "[::1]", "  ::1  ", "  [::1]  "]) {
      const server = await startServer({
        FIGMA_BRIDGE_HOST: rawHost,
      });

      const initialStatus = parseToolJson(await server.callTool("figma_status"));
      assert.equal(initialStatus.websocket, `ws://[::1]:${server.port}`);
      assert.equal(new URL(initialStatus.websocket).href, `ws://[::1]:${server.port}/`);

      const socket = await connectPluginSocket(initialStatus.websocket, {
        headers: { Origin: "null" },
      });
      server.sockets.add(socket);
      socket.on("close", () => server.sockets.delete(socket));
      assert.equal(socket.readyState, WebSocket.OPEN);

      const connectedStatus = parseToolJson(await server.callTool("figma_status"));
      assert.equal(connectedStatus.connected, true);
      socket.close();
    }

    const trimmedIpv4Server = await startServer({
      FIGMA_BRIDGE_HOST: "  127.0.0.1  ",
    });
    const ipv4Status = parseToolJson(await trimmedIpv4Server.callTool("figma_status"));
    assert.equal(ipv4Status.websocket, `ws://127.0.0.1:${trimmedIpv4Server.port}`);
  });

  it("fails fast with clean stdout when FIGMA_BRIDGE_HOST is empty or whitespace-only", async () => {
    const port = await getFreePort();
    for (const emptyHost of ["", "   ", "[]", "[ ]"]) {
      const result = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: emptyHost,
        FIGMA_BRIDGE_PORT: String(port),
      });

      assert.notEqual(result.code, 0, `Expected non-zero exit code for host "${emptyHost}"`);
      assert.equal(result.stdout, "", `Expected clean stdout for host "${emptyHost}"`);
      assert.match(result.stderr, /FIGMA_BRIDGE_HOST/);
    }
  });

  it("fails fast when FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS or FIGMA_BRIDGE_AUTH_TIMEOUT_MS is invalid", async () => {
    const port = await getFreePort();
    const invalidHeartbeat = await spawnServerProcess({
      FIGMA_BRIDGE_HOST: "127.0.0.1",
      FIGMA_BRIDGE_PORT: String(port),
      FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS: "0",
    });

    assert.notEqual(invalidHeartbeat.code, 0);
    assert.match(invalidHeartbeat.stderr, /FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS/);

    const invalidAuthTimeout = await spawnServerProcess({
      FIGMA_BRIDGE_HOST: "127.0.0.1",
      FIGMA_BRIDGE_PORT: String(port),
      FIGMA_BRIDGE_AUTH_TIMEOUT_MS: "0",
    });

    assert.notEqual(invalidAuthTimeout.code, 0);
    assert.match(invalidAuthTimeout.stderr, /FIGMA_BRIDGE_AUTH_TIMEOUT_MS/);
  });

  for (const envName of ["FIGMA_BRIDGE_HEARTBEAT_INTERVAL_MS", "FIGMA_BRIDGE_AUTH_TIMEOUT_MS"]) {
    it(`fails fast with clean stdout when ${envName} exceeds the Node.js timer limit`, async () => {
      const result = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: "127.0.0.1",
        FIGMA_BRIDGE_PORT: String(await getFreePort()),
        [envName]: "2147483648",
      });

      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, new RegExp(`Invalid ${envName} "2147483648".*2147483647`));
    });
  }

  it("fails fast with clean stdout when FIGMA_BRIDGE_PORT is invalid", async () => {
    for (const invalidPort of ["abc", "0", "65536", "-1", ""]) {
      const result = await spawnServerProcess({
        FIGMA_BRIDGE_HOST: "127.0.0.1",
        FIGMA_BRIDGE_PORT: invalidPort,
      });

      assert.notEqual(result.code, 0, `Expected non-zero exit code for port "${invalidPort}"`);
      assert.equal(result.stdout, "", `Expected clean stdout for port "${invalidPort}"`);
      assert.match(result.stderr, /Invalid FIGMA_BRIDGE_PORT/);
    }
  });
});
