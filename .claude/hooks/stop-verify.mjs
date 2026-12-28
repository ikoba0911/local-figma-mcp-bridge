import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const CHECK_SCRIPTS = ["format:check", "lint", "typecheck"];
const REQUIRED_PACKAGES = ["prettier", "eslint", "typescript"];
const MAX_OUTPUT_CHARS = 4000;

async function readHookInput() {
  if (process.stdin.isTTY) {
    return {};
  }

  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function skip(reason) {
  process.stderr.write(`[stop-verify] Skipping verification: ${reason}\n`);
  process.exit(0);
}

function isIgnoredOnlyPath(filePath) {
  return (
    /^packages\/[^/]+\/dist\//.test(filePath) ||
    filePath === "package-lock.json" ||
    filePath.endsWith(".tsbuildinfo")
  );
}

function parseChangedPaths(porcelainOutput) {
  const entries = porcelainOutput.split("\0");
  const paths = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.length < 4) {
      continue;
    }

    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    paths.push(filePath);

    // Rename and copy entries include a second NUL-terminated source path.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      i += 1;
    }
  }

  return paths;
}

function truncateOutput(text) {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_OUTPUT_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_OUTPUT_CHARS)}\n... (truncated)`;
}

async function main() {
  const hookInput = await readHookInput();

  // Prevent infinite continuation loops when already resuming from a Stop hook.
  if (hookInput.stop_hook_active === true) {
    process.exit(0);
  }

  const startDir =
    typeof hookInput.cwd === "string" && hookInput.cwd.length > 0
      ? hookInput.cwd
      : process.env.CLAUDE_PROJECT_DIR || process.cwd();

  if (!existsSync(startDir)) {
    skip(`working directory does not exist (${startDir}).`);
  }

  const topLevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: startDir,
    encoding: "utf8",
  });
  if (topLevel.error || topLevel.status !== 0) {
    const detail = topLevel.error ? topLevel.error.message : topLevel.stderr.trim();
    skip(`git repository root could not be resolved (${detail || "not a git repository"}).`);
  }

  const repoRoot = topLevel.stdout.trim();
  if (repoRoot.length === 0) {
    skip("git repository root is empty.");
  }

  const statusResult = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (statusResult.error || statusResult.status !== 0) {
    const detail = statusResult.error ? statusResult.error.message : statusResult.stderr.trim();
    skip(`git status failed (${detail || "unknown error"}).`);
  }

  const relevantChanges = parseChangedPaths(statusResult.stdout).filter(
    (filePath) => !isIgnoredOnlyPath(filePath),
  );
  if (relevantChanges.length === 0) {
    process.exit(0);
  }

  if (!existsSync(join(repoRoot, "package.json"))) {
    skip(`package.json not found in ${repoRoot}.`);
  }

  const missingPackages = REQUIRED_PACKAGES.filter(
    (pkg) => !existsSync(join(repoRoot, "node_modules", pkg, "package.json")),
  );
  if (missingPackages.length > 0) {
    skip(
      `dependencies are not installed in ${repoRoot} (missing ${missingPackages.join(", ")}). Run npm ci to enable Stop hook checks.`,
    );
  }

  const failures = [];
  for (const script of CHECK_SCRIPTS) {
    const result = spawnSync("npm", ["run", script], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (result.error) {
      skip(`failed to execute npm run ${script} (${result.error.message}).`);
    }

    if (result.status !== 0) {
      const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
      failures.push({ script, output: truncateOutput(combined) });
    }
  }

  if (failures.length > 0) {
    const summary = failures.map((item) => `npm run ${item.script}`).join(", ");
    const details = failures
      .map((item) => `--- npm run ${item.script} ---\n${item.output}`)
      .join("\n\n");
    // Blocking is expressed as JSON on stdout with exit 0, because a Stop hook
    // with empty stdout whose stderr contains "No such file" is not blocked on exit 2
    const reason = `Verification failed (${summary}). Fix the reported issues before stopping:\n\n${details}`;
    process.stdout.write(`${JSON.stringify({ decision: "block", reason })}\n`);
  }

  process.exit(0);
}

await main();
