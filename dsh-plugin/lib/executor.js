import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exec, spawn } from "node:child_process";
import { promisify } from "node:util";
import { computeWorkspaceDiff, ensureWorkspace, snapshotWorkspace, tailLines } from "./workspace.js";

const execAsync = promisify(exec);

const BUNDLED_DSH_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeekHarness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
  "C:\\Program Files\\DeepSeekHarness\\resources\\runtime\\cli\\bin\\dsh.cmd",
];

const RETRY_DELAYS_MS = [2000, 4000, 8000];
const TRANSIENT_ERROR_RE =
  /(ECONNRESET|ETIMEDOUT|ECONNREFUSED|fetch failed|TRANSPORT|TIMEOUT|IDLE_TIMEOUT|Request timed out|\b429\b|\b500\b|\b502\b|\b503\b|\b504\b|HTTP\s*5\d\d)/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveDshBinary() {
  if (process.env.DSH_BIN && fs.existsSync(process.env.DSH_BIN)) {
    return process.env.DSH_BIN;
  }
  for (const candidate of BUNDLED_DSH_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "dsh";
}

function buildInnerPrompt(spec, attempt, lastVerification, missingTargetFiles = []) {
  const inputFiles = Array.isArray(spec.input_files) ? spec.input_files : [];
  const targetFiles = Array.isArray(spec.target_files) ? spec.target_files : [];

  const lines = [
    `# DSH Execution Task (${spec.task_id})`,
    `Mode: ${spec.mode} | OuterLoop: ${spec.outer_loop_count ?? 0} | InnerAttempt: ${attempt}`,
    "",
    "## Goal (Wish)",
    spec.wish,
    "",
    "## Allowed Input Files (Context Protection)",
    inputFiles.length > 0 ? inputFiles.map((f) => `- ${f}`).join("\n") : "- None",
    "STRICT RULE: You are ONLY allowed to read the files listed in input_files above. Do NOT scan the full workspace, history directories, or `_archive/`.",
    "",
    "## Required Target Files",
    targetFiles.map((f) => `- ${f}`).join("\n"),
    "",
  ];

  if (Array.isArray(spec.constraints) && spec.constraints.length > 0) {
    lines.push("## Hard Constraints");
    for (const c of spec.constraints) lines.push(`- ${c}`);
    lines.push("");
  }

  if (spec.mode === "rework_delta" && spec.reject_reason) {
    lines.push("## Neon Architecture Review Rejection Reason (Fix This)");
    lines.push(spec.reject_reason);
    lines.push("");
  }

  if (missingTargetFiles.length > 0) {
    lines.push(
      "## CRITICAL: Target Files Not Written Yet",
      `检测到目标文件尚未写入磁盘（缺失: ${missingTargetFiles.join(", ")}）。立即停止所有文字分析，直接调用写文件工具将完整内容写入指定路径。`,
      ""
    );
  } else if (attempt > 0 && lastVerification) {
    lines.push("## Previous Inner Verification Failure (Self-Repair)");
    lines.push(`Command: ${lastVerification.cmd}`);
    if (lastVerification.stdout_tail) {
      lines.push("Stdout tail:", "```", lastVerification.stdout_tail, "```");
    }
    if (lastVerification.stderr_tail) {
      lines.push("Stderr tail:", "```", lastVerification.stderr_tail, "```");
    }
    lines.push("");
  }

  if (spec.verify_cmd) {
    lines.push("## Verification Command", `Ensure \`${spec.verify_cmd}\` passes before finishing.`, "");
  }

  lines.push("Implement the changes directly in the target files and keep your final reply concise.");
  return lines.join("\n");
}

function terminateChild(child) {
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill errors if already exited
  }
  if (process.platform === "win32" && child.pid) {
    setTimeout(() => {
      if (child.exitCode === null && !child.killed) {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      }
    }, 1500);
  }
}

export function runDshHeadless(
  promptText,
  rootPath,
  modelConfig = {},
  logFile = null,
  timeouts = {}
) {
  const idleTimeoutMs = Number(timeouts.idleTimeoutMs ?? 120000);
  const hardTimeoutMs = Number(timeouts.hardTimeoutMs ?? 3600000);

  return new Promise((resolve, reject) => {
    const dshBin = resolveDshBinary();
    const args = ["headless", "--permission-mode", "danger-full-access", "--approval-policy", "never", "-"];

    const env = { ...process.env };
    const existingOpts = env.NODE_OPTIONS || "";
    if (!existingOpts.includes("--no-network-family-autoselection")) {
      env.NODE_OPTIONS = `${existingOpts} --no-network-family-autoselection`.trim();
    }
    if (modelConfig.model) env.DSH_MODEL = modelConfig.model;
    if (modelConfig.provider) env.DSH_PROVIDER = modelConfig.provider;

    const isCmd = dshBin.toLowerCase().endsWith(".cmd") || dshBin.toLowerCase().endsWith(".bat");
    const child = spawn(dshBin, args, {
      cwd: rootPath,
      env,
      shell: isCmd,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timeoutKind = null;
    let idleTimer = null;
    let hardTimer = null;

    const clearAllTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      idleTimer = null;
      hardTimer = null;
    };

    const resetIdleTimer = () => {
      if (idleTimeoutMs <= 0 || timedOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutKind = "idle";
        if (logFile) {
          fs.appendFileSync(
            logFile,
            `\n[dsh-neon-bridge] IDLE_TIMEOUT: no output for ${idleTimeoutMs}ms, terminating PID ${child.pid}\n`
          );
        }
        terminateChild(child);
      }, idleTimeoutMs);
    };

    if (hardTimeoutMs > 0) {
      hardTimer = setTimeout(() => {
        timedOut = true;
        timeoutKind = "hard";
        if (logFile) {
          fs.appendFileSync(
            logFile,
            `\n[dsh-neon-bridge] HARD_TIMEOUT: exceeded ${hardTimeoutMs}ms, terminating PID ${child.pid}\n`
          );
        }
        terminateChild(child);
      }, hardTimeoutMs);
    }

    resetIdleTimer();

    child.stdout.on("data", (d) => {
      resetIdleTimer();
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      resetIdleTimer();
      const s = d.toString("utf8");
      stderr += s;
      if (logFile) fs.appendFileSync(logFile, s);
    });
    child.on("error", (err) => {
      clearAllTimers();
      reject(err);
    });
    child.on("close", (code) => {
      clearAllTimers();
      if (timedOut) {
        const label = timeoutKind === "idle" ? `IDLE_TIMEOUT (${idleTimeoutMs}ms)` : `HARD_TIMEOUT (${hardTimeoutMs}ms)`;
        stderr += `\n[dsh-neon-bridge] dsh aborted due to ${label}`;
      }
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), stdout, stderr, timedOut, timeoutKind });
    });

    child.stdin.write(promptText, "utf8");
    child.stdin.end();
  });
}

export async function runDshWithRetry(
  promptText,
  rootPath,
  modelConfig,
  logFile,
  timeouts,
  runner = runDshHeadless,
  retryDelays = RETRY_DELAYS_MS
) {
  let lastResult = null;
  for (let retryIdx = 0; retryIdx <= retryDelays.length; retryIdx++) {
    try {
      const res = await runner(promptText, rootPath, modelConfig, logFile, timeouts);
      lastResult = res;
      const combinedErr = `${res.stderr || ""}\n${res.stdout || ""}`;
      const isIdleTimeout = res.timedOut && res.timeoutKind === "idle";
      const isTransient = res.exitCode !== 0 && (isIdleTimeout || TRANSIENT_ERROR_RE.test(combinedErr));
      if (!isTransient || retryIdx === retryDelays.length) {
        return res;
      }
      const match = combinedErr.match(TRANSIENT_ERROR_RE);
      const reason = isIdleTimeout
        ? `IDLE_TIMEOUT(${timeouts.idleTimeoutMs}ms)`
        : (match ? match[0] : `exit(${res.exitCode})`);
      const delay = retryDelays[retryIdx];
      if (logFile) {
        fs.appendFileSync(
          logFile,
          `\n[dsh-neon-bridge] Retry ${retryIdx + 1}/${retryDelays.length} after ${delay}ms due to: ${reason}\n`
        );
      }
      await sleep(delay);
    } catch (err) {
      const msg = err?.message || String(err);
      if (retryIdx === retryDelays.length) {
        throw err;
      }
      const delay = retryDelays[retryIdx];
      if (logFile) {
        fs.appendFileSync(
          logFile,
          `\n[dsh-neon-bridge] Retry ${retryIdx + 1}/${retryDelays.length} after ${delay}ms due to exception: ${msg}\n`
        );
      }
      await sleep(delay);
    }
  }
  return lastResult;
}

function checkTargetFilesOnDisk(rootPath, targetFiles, changedFiles) {
  const missing = [];
  for (const rel of targetFiles) {
    const abs = path.resolve(rootPath, rel);
    if (!fs.existsSync(abs)) {
      missing.push(rel);
    }
  }
  return {
    missing,
    hasChanges: Array.isArray(changedFiles) && changedFiles.length > 0,
  };
}

async function runVerification(verifyCmd, rootPath) {
  if (!verifyCmd || !verifyCmd.trim()) {
    return { cmd: "", passed: true, stdout_tail: "", stderr_tail: "" };
  }
  try {
    const { stdout, stderr } = await execAsync(verifyCmd, {
      cwd: rootPath,
      timeout: 600000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      cmd: verifyCmd,
      passed: true,
      stdout_tail: tailLines(stdout, 30),
      stderr_tail: tailLines(stderr, 30),
    };
  } catch (err) {
    return {
      cmd: verifyCmd,
      passed: false,
      stdout_tail: tailLines(err.stdout || "", 30),
      stderr_tail: tailLines(err.stderr || err.message || "", 30),
    };
  }
}

function fingerprintFailure(diffResult, verification) {
  return crypto
    .createHash("sha1")
    .update(
      JSON.stringify({
        files: diffResult.changedFiles,
        diff: diffResult.gitDiff,
        out: verification.stdout_tail,
        err: verification.stderr_tail,
      })
    )
    .digest("hex");
}

/**
 * Execute a WishSpec / ReworkSpec with DSH inner self-improvement loop,
 * watchdog idle+hard timeouts, exponential-backoff retries, disk pre-check, and stagnation breaker.
 */
export async function executeDshTask(spec, config = {}) {
  const startMs = Date.now();
  const traceId = `dsh-trace-${crypto.randomUUID()}`;
  const { rootPath, dshWorkspaceId } = ensureWorkspace(spec.workspace);
  const beforeSnap = snapshotWorkspace(rootPath);

  const maxRetries = Math.max(0, Number.isInteger(spec.max_inner_retries) ? spec.max_inner_retries : 4);
  const idleTimeoutMs = Number(process.env.DSH_IDLE_TIMEOUT_MS || spec.idle_timeout_ms || 120000);
  const hardTimeoutMs = Number(
    process.env.DSH_HARD_TIMEOUT_MS ||
      process.env.DSH_ATTEMPT_TIMEOUT_MS ||
      spec.hard_timeout_ms ||
      spec.attempt_timeout_ms ||
      3600000
  );
  const timeouts = { idleTimeoutMs, hardTimeoutMs };

  const logsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const taskLogFile = path.join(logsDir, `${spec.task_id.replace(/[^a-zA-Z0-9._-]/g, "_")}.log`);
  fs.writeFileSync(
    taskLogFile,
    `[dsh-neon-bridge] Starting task ${spec.task_id} in ${rootPath} (idleTimeoutMs=${idleTimeoutMs}, hardTimeoutMs=${hardTimeoutMs}, retryPolicy=3x[2s,4s,8s])\n`,
    "utf8"
  );

  let innerRetriesUsed = 0;
  let lastVerification = { cmd: spec.verify_cmd || "", passed: false, stdout_tail: "", stderr_tail: "" };
  let lastDiff = { changedFiles: [], gitDiff: "" };
  let prevFingerprint = null;
  let pendingMissingFiles = [];
  let status = "failed";

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) innerRetriesUsed = attempt;
    fs.appendFileSync(taskLogFile, `\n--- Inner Attempt ${attempt} (${new Date().toISOString()}) ---\n`);

    const promptText = buildInnerPrompt(
      spec,
      attempt,
      attempt > 0 ? lastVerification : null,
      pendingMissingFiles
    );
    const dshRun = await runDshWithRetry(promptText, rootPath, config, taskLogFile, timeouts);

    lastDiff = await computeWorkspaceDiff(rootPath, beforeSnap);
    const diskCheck = checkTargetFilesOnDisk(rootPath, spec.target_files || [], lastDiff.changedFiles);
    fs.appendFileSync(
      taskLogFile,
      `[dsh-neon-bridge] Target-files disk check: missing=${JSON.stringify(diskCheck.missing)}, changed_files=${JSON.stringify(lastDiff.changedFiles)}\n`
    );

    if (diskCheck.missing.length > 0 || !diskCheck.hasChanges) {
      pendingMissingFiles = diskCheck.missing.length > 0 ? diskCheck.missing : (spec.target_files || []);
      fs.appendFileSync(
        taskLogFile,
        `[dsh-neon-bridge] Skipping verify_cmd due to missing target files or empty changed_files; injecting write-now directive.\n`
      );
      lastVerification = {
        cmd: spec.verify_cmd || "",
        passed: false,
        stdout_tail: "",
        stderr_tail: `Target files not written yet (missing: ${pendingMissingFiles.join(", ")})`,
      };
      continue;
    }

    pendingMissingFiles = [];
    lastVerification = await runVerification(spec.verify_cmd, rootPath);

    if (dshRun.exitCode !== 0 && !spec.verify_cmd) {
      lastVerification = {
        cmd: "dsh headless",
        passed: false,
        stdout_tail: tailLines(dshRun.stdout, 30),
        stderr_tail: tailLines(dshRun.stderr, 30),
      };
    }

    if (lastVerification.passed && (spec.verify_cmd || dshRun.exitCode === 0)) {
      status = "success";
      break;
    }

    const fp = fingerprintFailure(lastDiff, lastVerification);
    if (prevFingerprint && fp === prevFingerprint) {
      status = "stagnated";
      break;
    }
    prevFingerprint = fp;
  }

  return {
    task_id: spec.task_id,
    dsh_workspace_id: dshWorkspaceId,
    status,
    inner_retries_used: innerRetriesUsed,
    changed_files: lastDiff.changedFiles,
    git_diff: lastDiff.gitDiff,
    verification: lastVerification,
    duration_ms: Date.now() - startMs,
    dsh_trace_id: traceId,
  };
}
