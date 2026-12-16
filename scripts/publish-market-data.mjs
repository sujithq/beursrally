import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const QUOTE_SCHEDULE = "*/5 7-17 * * 1-5";
const HISTORY_SCHEDULE = "30 22 * * 1-5";
const MODES = {
  quotes: ["quotes.json"],
  history: ["market-history.json"],
  both: ["quotes.json", "market-history.json"],
};
const GENERATORS = {
  quotes: ["node", ["scripts/update-quotes.mjs"]],
  history: ["node", ["scripts/update-market-history.mjs"]],
};

function execute(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      shell: false,
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (!options.inherit) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function command(commandName, args, options = {}) {
  const result = await execute(commandName, args, options);
  if (result.code !== 0 && !options.allowFailure) {
    const detail = result.stderr.trim() || result.stdout.trim() || "No command output";
    throw new Error(`${commandName} ${args.join(" ")} failed (${result.code}): ${detail}`);
  }
  return result;
}

function git(cwd, args, options = {}) {
  return command("git", args, { cwd, ...options });
}

export function publicationMode({
  eventName = process.env.GITHUB_EVENT_NAME,
  schedule = process.env.MARKET_DATA_SCHEDULE,
  manualMode = process.env.MARKET_DATA_MODE,
} = {}) {
  if (eventName === "workflow_dispatch") {
    if (Object.hasOwn(MODES, manualMode)) {
      return manualMode;
    }
    throw new Error(`Unsupported manual market-data mode: ${manualMode || "(missing)"}`);
  }
  if (eventName === "schedule" && schedule === QUOTE_SCHEDULE) {
    return "quotes";
  }
  if (eventName === "schedule" && schedule === HISTORY_SCHEDULE) {
    return "history";
  }
  throw new Error(
    `Unsupported market-data invocation: event=${eventName || "(missing)"}, ` +
    `schedule=${schedule || "(missing)"}`,
  );
}

function commitMessage(mode) {
  if (mode === "quotes") {
    return "Refresh market quotes";
  }
  if (mode === "history") {
    return "Append daily market history";
  }
  return "Refresh market data";
}

function statusPaths(status) {
  return status
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^"(.*)"$/, "$1"));
}

async function readSnapshotSummary(worktree, mode, attemptedAt) {
  const summary = {
    attemptedAt,
    providerStatus: "complete",
    quoteCheckedAt: "",
    quoteStaleCount: 0,
    quoteErrorCount: 0,
    historyGeneratedAt: "",
    historyErrorCount: 0,
  };
  const providerStatuses = [];
  if (mode === "quotes" || mode === "both") {
    const payload = JSON.parse(await readFile(path.join(worktree, "quotes.json"), "utf8"));
    summary.quoteCheckedAt = payload.checkedAt || "";
    summary.quoteStaleCount = Array.isArray(payload.quotes)
      ? payload.quotes.filter((quote) => quote.stale === true).length
      : 0;
    summary.quoteErrorCount = Array.isArray(payload.errors) ? payload.errors.length : 0;
    providerStatuses.push(payload.status || "unknown");
  }
  if (mode === "history" || mode === "both") {
    const payload = JSON.parse(
      await readFile(path.join(worktree, "market-history.json"), "utf8"),
    );
    summary.historyGeneratedAt = payload.generatedAt || "";
    summary.historyErrorCount = Array.isArray(payload.errors) ? payload.errors.length : 0;
    providerStatuses.push(payload.status || "unknown");
  }
  if (providerStatuses.some((status) => status !== "complete")) {
    summary.providerStatus = "partial";
  }
  return summary;
}

async function generate(worktree, mode, generators) {
  const selected = mode === "both" ? ["quotes", "history"] : [mode];
  for (const generatorName of selected) {
    const generator = generators[generatorName];
    if (typeof generator === "function") {
      await generator({ worktree, mode: generatorName });
      continue;
    }
    const [executable, args] = generator || GENERATORS[generatorName];
    await command(executable, args, { cwd: worktree, inherit: true });
  }
}

async function cleanupWorktree(root, worktree) {
  const result = await git(root, ["worktree", "remove", "--force", worktree], {
    allowFailure: true,
  });
  if (result.code !== 0) {
    console.warn(`::warning::Could not remove temporary worktree ${worktree}: ${result.stderr.trim()}`);
  }
}

export async function publishMarketData(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const mode = options.mode || publicationMode();
  if (!Object.hasOwn(MODES, mode)) {
    throw new Error(`Unsupported market-data mode: ${mode}`);
  }
  const remote = options.remote || "origin";
  const branch = options.branch || "main";
  const maxAttempts = options.maxAttempts || 3;
  const tempRoot = options.tempRoot || path.join(tmpdir(), "keystone-market-publisher");
  const generators = options.generators || GENERATORS;
  const files = MODES[mode];
  const attemptedAt = options.attemptedAt || new Date().toISOString();
  await mkdir(tempRoot, { recursive: true });

  let lastPushError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await git(root, ["fetch", "--quiet", remote, branch]);
    const worktree = path.join(
      tempRoot,
      `attempt-${process.pid}-${Date.now()}-${attempt}`,
    );
    await git(root, [
      "worktree",
      "add",
      "--quiet",
      "--detach",
      worktree,
      `${remote}/${branch}`,
    ]);
    try {
      await git(worktree, ["config", "user.name", "github-actions[bot]"]);
      await git(worktree, [
        "config",
        "user.email",
        "41898282+github-actions[bot]@users.noreply.github.com",
      ]);
      await generate(worktree, mode, generators);
      const status = await git(worktree, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ]);
      const unexpectedPaths = statusPaths(status.stdout).filter(
        (file) => !files.includes(file),
      );
      if (unexpectedPaths.length) {
        throw new Error(
          `Market-data generation changed unexpected paths: ${unexpectedPaths.join(", ")}`,
        );
      }

      await git(worktree, ["add", "--", ...files]);
      const staged = await git(
        worktree,
        ["diff", "--cached", "--quiet", "--", ...files],
        { allowFailure: true },
      );
      const summary = await readSnapshotSummary(worktree, mode, attemptedAt);
      if (staged.code === 0) {
        return {
          ...summary,
          changed: false,
          commitSha: "",
          changedFiles: [],
          attempts: attempt,
          mode,
        };
      }
      if (staged.code !== 1) {
        throw new Error(`Could not inspect staged market-data changes (${staged.code}).`);
      }
      const changedFiles = (await git(worktree, [
        "diff",
        "--cached",
        "--name-only",
        "--",
        ...files,
      ])).stdout.trim().split("\n").filter(Boolean);
      await git(worktree, [
        "commit",
        "-m",
        commitMessage(mode),
        "-m",
        "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>",
      ]);
      const commitSha = (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      if (typeof options.beforePush === "function") {
        await options.beforePush({ attempt, worktree, commitSha });
      }
      const pushed = await git(
        worktree,
        ["push", remote, "HEAD:refs/heads/main"],
        { allowFailure: true },
      );
      if (pushed.code === 0) {
        return {
          ...summary,
          changed: true,
          commitSha,
          changedFiles,
          attempts: attempt,
          mode,
        };
      }
      lastPushError = pushed.stderr.trim() || pushed.stdout.trim() || "git push failed";
      console.warn(
        `::warning title=Market-data push retry::Attempt ${attempt} was rejected; ` +
        "regenerating from fresh origin/main.",
      );
      console.warn(lastPushError);
    } finally {
      await cleanupWorktree(root, worktree);
    }
  }
  throw new Error(
    `Market data could not be published after ${maxAttempts} attempts: ${lastPushError}`,
  );
}

async function appendOutput(result) {
  if (!process.env.GITHUB_OUTPUT) {
    return;
  }
  const outputs = {
    changed: result.changed,
    commit_sha: result.commitSha,
    mode: result.mode,
    attempts: result.attempts,
    changed_files: result.changedFiles.join(","),
    attempted_at: result.attemptedAt,
    provider_status: result.providerStatus,
    quote_checked_at: result.quoteCheckedAt,
    quote_stale_count: result.quoteStaleCount,
    quote_error_count: result.quoteErrorCount,
    history_generated_at: result.historyGeneratedAt,
    history_error_count: result.historyErrorCount,
  };
  const body = Object.entries(outputs)
    .map(([key, value]) => `${key}=${String(value ?? "").replace(/[\r\n]+/g, " ")}`)
    .join("\n");
  await appendFile(process.env.GITHUB_OUTPUT, `${body}\n`, "utf8");
}

async function appendSummary(result) {
  if (!process.env.GITHUB_STEP_SUMMARY) {
    return;
  }
  const outcome = result.changed
    ? `Published commit \`${result.commitSha}\` (${result.changedFiles.join(", ")}).`
    : "Refresh attempted; published market data was unchanged.";
  const provider = result.providerStatus === "complete"
    ? "All selected providers completed."
    : "Provider refresh was partial; last-known-good values are marked stale in the app.";
  const quote = result.mode === "quotes" || result.mode === "both"
    ? `\n- Quote data updated: \`${result.quoteCheckedAt}\``
    : "";
  const history = result.mode === "history" || result.mode === "both"
    ? `\n- History data updated: \`${result.historyGeneratedAt}\``
    : "";
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Market-data publication",
      "",
      `- Mode: \`${result.mode}\``,
      `- Refresh attempted: \`${result.attemptedAt}\``,
      `- Outcome: ${outcome}`,
      `- Push attempts: ${result.attempts}`,
      `- Provider status: ${provider}`,
      quote,
      history,
      "",
    ].join("\n"),
    "utf8",
  );
  if (result.providerStatus !== "complete") {
    console.warn(
      "::warning title=Partial market-data provider refresh::" +
      "Last-known-good values were preserved and published as stale.",
    );
  }
}

async function main() {
  const mode = publicationMode();
  const result = await publishMarketData({ mode });
  await appendOutput(result);
  await appendSummary(result);
  console.log(
    result.changed
      ? `Published ${mode} as ${result.commitSha} after ${result.attempts} attempt(s).`
      : `Refresh attempted for ${mode}; no material data update was needed.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
