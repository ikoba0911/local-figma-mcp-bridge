import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(root, "..");
const dist = join(packageRoot, "dist");

export const UI_SCRIPT_PLACEHOLDER = '<script src="ui.js"></script>';

export function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, "<\\/script");
}

export function inlineUiScript(html, js) {
  if (!html.includes(UI_SCRIPT_PLACEHOLDER)) {
    throw new Error(`Expected ${UI_SCRIPT_PLACEHOLDER} placeholder in ui.html`);
  }

  return html.replace(
    UI_SCRIPT_PLACEHOLDER,
    () => `<script>\n${escapeInlineScript(js)}\n</script>`,
  );
}

export async function build() {
  await mkdir(dist, { recursive: true });

  await esbuild.build({
    entryPoints: [join(packageRoot, "src/main.ts")],
    outfile: join(dist, "main.js"),
    bundle: true,
    target: "es2017",
    format: "iife",
  });

  const uiBuild = await esbuild.build({
    entryPoints: [join(packageRoot, "src/ui.ts")],
    bundle: true,
    target: "es2017",
    format: "iife",
    write: false,
  });

  const uiHtml = await readFile(join(packageRoot, "src/ui.html"), "utf8");
  const uiJs = uiBuild.outputFiles[0].text;
  await writeFile(join(dist, "ui.html"), inlineUiScript(uiHtml, uiJs));
  await copyFile(join(packageRoot, "src/manifest.json"), join(dist, "manifest.json"));
}

const isDirectRun =
  process.argv[1] !== undefined &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (isDirectRun) {
  await build();
}
