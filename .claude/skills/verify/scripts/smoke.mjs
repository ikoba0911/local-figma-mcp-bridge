import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..", "..", "..", "..");
const serverEntryPath = join(repoRoot, "packages", "mcp-server", "dist", "index.js");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate an ephemeral loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
  });
}

async function main() {
  const port = await getFreePort();
  // Generate an ephemeral per-run token in memory and never log or persist it.
  const token = randomBytes(16).toString("hex");

  const child = spawn(process.execPath, [serverEntryPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      FIGMA_BRIDGE_HOST: "127.0.0.1",
      FIGMA_BRIDGE_PORT: String(port),
      FIGMA_BRIDGE_TOKEN: token,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrOutput = "";
  let nextId = 1;
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        const message = JSON.parse(line);
        if (message.id !== undefined && pending.has(message.id)) {
          const entry = pending.get(message.id);
          clearTimeout(entry.timer);
          pending.delete(message.id);
          entry.resolve(message);
        }
      }
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrOutput += chunk;
  });

  child.on("exit", (code, signal) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(
        new Error(
          `MCP server exited before responding to request ${String(id)} (code=${String(code)}, signal=${String(signal)}). ${stderrOutput.trim()}`,
        ),
      );
    }
    pending.clear();
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} response.`));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      const payload = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });

  let ws;
  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-smoke", version: "0.1.0" },
    });
    assert.equal(init.result?.serverInfo?.name, "local-figma-mcp-bridge");

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );

    const listResponse = await rpc("tools/list");
    const toolNames = listResponse.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(toolNames, [
      "figma_export_selection",
      "figma_file_info",
      "figma_get_selection",
      "figma_status",
    ]);

    const statusBefore = JSON.parse(
      (await rpc("tools/call", { name: "figma_status", arguments: {} })).result.content[0].text,
    );
    assert.equal(statusBefore.connected, false);
    assert.equal(statusBefore.websocket, `ws://127.0.0.1:${String(port)}`);

    ws = new WebSocket(`ws://127.0.0.1:${String(port)}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out authenticating WebSocket.")),
        5000,
      );
      ws.addEventListener(
        "open",
        () => {
          ws.send(JSON.stringify({ type: "auth", token }));
        },
        { once: true },
      );
      ws.addEventListener(
        "message",
        (event) => {
          const message = JSON.parse(String(event.data));
          if (message.type === "auth_ok") {
            clearTimeout(timer);
            resolve();
          }
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        (event) => {
          clearTimeout(timer);
          reject(new Error(`WebSocket connection error: ${String(event.type)}`));
        },
        { once: true },
      );
    });

    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "command" && message.command === "fileInfo") {
        ws.send(
          JSON.stringify({
            id: message.id,
            type: "result",
            payload: { fileName: "Smoke Test", pageName: "Page 1" },
          }),
        );
      }
    });

    const statusAfter = JSON.parse(
      (await rpc("tools/call", { name: "figma_status", arguments: {} })).result.content[0].text,
    );
    assert.equal(statusAfter.connected, true);

    const fileInfo = JSON.parse(
      (await rpc("tools/call", { name: "figma_file_info", arguments: {} })).result.content[0].text,
    );
    assert.equal(fileInfo.fileName, "Smoke Test");
    assert.equal(fileInfo.pageName, "Page 1");

    process.stdout.write(
      `Smoke verification passed on ws://127.0.0.1:${String(port)} (4 MCP tools, authenticated bridge round-trip OK).\n`,
    );
  } finally {
    if (ws !== undefined && ws.readyState !== WebSocket.CLOSED) {
      ws.close();
    }
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child, 2000);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForExit(child, 1000);
      }
    }
  }
}

await main();
