import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inlineUiScript } from "../packages/figma-plugin/scripts/build.mjs";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, "..");
const figmaPluginRoot = join(repoRoot, "packages", "figma-plugin");
const mcpServerRoot = join(repoRoot, "packages", "mcp-server");

describe("build artifacts and Figma plugin manifest invariants", () => {
  it("keeps packages/figma-plugin/scripts/build.mjs syntactically valid", async () => {
    const buildScript = join(figmaPluginRoot, "scripts", "build.mjs");
    await execFileAsync(process.execPath, ["--check", buildScript]);
  });

  it("keeps source and built Figma plugin manifests identical and valid", async () => {
    const srcManifestRaw = await readFile(join(figmaPluginRoot, "src", "manifest.json"), "utf8");
    const distManifestRaw = await readFile(join(figmaPluginRoot, "dist", "manifest.json"), "utf8");

    assert.equal(distManifestRaw, srcManifestRaw);

    const manifest = JSON.parse(distManifestRaw);
    assert.equal(manifest.name, "Local Figma MCP Bridge");
    assert.equal(manifest.id, "local-figma-mcp-bridge");
    assert.equal(manifest.api, "1.0.0");
    assert.equal(manifest.main, "main.js");
    assert.equal(manifest.ui, "ui.html");
    assert.equal(manifest.documentAccess, "dynamic-page");
    assert.ok(Array.isArray(manifest.editorType) && manifest.editorType.includes("figma"));
    assert.deepEqual(manifest.networkAccess?.allowedDomains, ["none"]);
    assert.ok(
      Array.isArray(manifest.networkAccess?.devAllowedDomains) &&
        manifest.networkAccess.devAllowedDomains.includes("ws://localhost:8787") &&
        manifest.networkAccess.devAllowedDomains.includes("http://localhost:8787"),
    );
  });

  it("produces non-empty built Figma plugin main.js and inlined ui.html referenced by manifest", async () => {
    const manifest = JSON.parse(
      await readFile(join(figmaPluginRoot, "dist", "manifest.json"), "utf8"),
    );
    const mainPath = join(figmaPluginRoot, "dist", manifest.main);
    const uiPath = join(figmaPluginRoot, "dist", manifest.ui);
    const orphanedUiJsPath = join(figmaPluginRoot, "dist", "ui.js");

    const [mainStat, uiHtml] = await Promise.all([stat(mainPath), readFile(uiPath, "utf8")]);

    await assert.rejects(stat(orphanedUiJsPath), { code: "ENOENT" });

    assert.ok(mainStat.isFile() && mainStat.size > 0, "dist/main.js must be non-empty");
    assert.ok(uiHtml.length > 0, "dist/ui.html must be non-empty");
    assert.ok(
      !uiHtml.includes('<script src="ui.js"></script>'),
      "dist/ui.html must inline the bundled UI script instead of referencing external ui.js",
    );
    assert.ok(uiHtml.includes("<script>") && uiHtml.includes("</script>"));
    assert.ok(
      uiHtml.includes('http-equiv="Content-Security-Policy"'),
      "dist/ui.html must include a Content-Security-Policy meta tag",
    );
    assert.ok(uiHtml.includes("default-src 'none'"));
    assert.ok(uiHtml.includes("style-src 'unsafe-inline'"));
    assert.ok(uiHtml.includes("script-src 'unsafe-inline'"));
    assert.ok(
      uiHtml.includes("connect-src ws://localhost:* ws://127.0.0.1:* ws://[::1]:*"),
      "dist/ui.html CSP must allow loopback WebSocket connections",
    );
    assert.match(uiHtml, /<html\b[^>]*\slang="en"/);
    assert.match(uiHtml, /<span\b(?=[^>]*\sid="dot")(?=[^>]*\saria-hidden="true")[^>]*>/);
    for (const id of ["status", "hint"]) {
      assert.match(
        uiHtml,
        new RegExp(
          `<[^>]+(?=[^>]*\\sid="${id}")(?=[^>]*\\srole="status")(?=[^>]*\\saria-atomic="true")[^>]*>`,
        ),
      );
    }
    assert.ok(uiHtml.includes('id="url"'));
    assert.ok(uiHtml.includes('id="token"'));
    assert.ok(uiHtml.includes('id="toggle-token"'));
    assert.ok(uiHtml.includes('id="reconnect"'));
  });

  it("safely inlines UI script containing replacement patterns and closing script tags", () => {
    const template = '<html><body><script src="ui.js"></script><p>tail</p></body></html>';
    const trickyJs = "const a = \"$& $' $` $$ $1\"; const b = '</script>'; const c = '</SCRIPT>';";
    const result = inlineUiScript(template, trickyJs);

    assert.ok(!result.includes('<script src="ui.js"></script>'));
    assert.ok(result.includes('"$& $\' $` $$ $1"'), "must not interpret String.replace $ patterns");
    assert.ok(
      !result.includes("'</script>'") && !result.includes("'</SCRIPT>'"),
      "must escape closing </script> tags in bundled JS",
    );
    assert.ok(result.includes("'<\\/script>'"));
    assert.ok(result.endsWith("</script><p>tail</p></body></html>"));

    assert.throws(
      () => inlineUiScript("<html><body></body></html>", "console.log(1);"),
      /Expected <script src="ui\.js"><\/script>/,
    );
  });

  it("produces a valid built MCP server entrypoint", async () => {
    const serverEntry = join(mcpServerRoot, "dist", "index.js");
    const entryStat = await stat(serverEntry);
    assert.ok(
      entryStat.isFile() && entryStat.size > 0,
      "packages/mcp-server/dist/index.js must exist",
    );
    await execFileAsync(process.execPath, ["--check", serverEntry]);
  });

  it("declares supported Node.js engine and repository metadata in root package.json", async () => {
    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
    assert.equal(pkg.engines?.node, ">=22");
    assert.equal(typeof pkg.scripts?.test, "string");
    assert.ok(pkg.scripts.test.length > 0);
    assert.equal(typeof pkg.repository?.url, "string");
    assert.equal(typeof pkg.homepage, "string");
    assert.equal(typeof pkg.bugs?.url, "string");
  });
});
