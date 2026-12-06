#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

function parseArgs(argv) {
  const opts = {
    specFile: null,
    outFile: null,
    baseUrl: (process.env.DSH_NEON_URL || "http://127.0.0.1:3847").replace(/\/+$/, ""),
    timeoutSec: 3900,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--spec" || a === "-SpecFile") {
      opts.specFile = argv[++i];
    } else if (a === "--out" || a === "-OutFile") {
      opts.outFile = argv[++i];
    } else if (a === "--url" || a === "-BaseUrl") {
      opts.baseUrl = String(argv[++i] || "").replace(/\/+$/, "");
    } else if (a === "--timeout-sec" || a === "-TimeoutSec") {
      opts.timeoutSec = Number(argv[++i] || 3900);
    } else if (!a.startsWith("-") && !opts.specFile) {
      opts.specFile = a;
    }
  }
  return opts;
}

function failValidation(msg) {
  console.error(`VALIDATION_ERROR: ${msg}`);
  process.exit(10);
}

function validateWishSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    failValidation("Spec must be a JSON object");
  }
  if (typeof spec.task_id !== "string" || !spec.task_id.trim()) {
    failValidation("task_id is required");
  }
  if (spec.mode !== "wish_autonomous" && spec.mode !== "rework_delta") {
    failValidation("mode must be 'wish_autonomous' or 'rework_delta'");
  }
  if (!spec.workspace || typeof spec.workspace.root_path !== "string" || !spec.workspace.root_path.trim()) {
    failValidation("workspace.root_path is required");
  }
  if (typeof spec.wish !== "string" || !spec.wish.trim()) {
    failValidation("wish is required");
  }
  if (spec.wish.length > 500) {
    failValidation(`wish exceeds 500 chars (${spec.wish.length} chars). Split into smaller micro-tasks.`);
  }
  if (!Array.isArray(spec.input_files) || spec.input_files.length > 2) {
    const got = Array.isArray(spec.input_files) ? spec.input_files.length : "missing";
    failValidation(`input_files is required and must have <= 2 items (got: ${got})`);
  }
  if (!Array.isArray(spec.target_files) || spec.target_files.length < 1 || spec.target_files.length > 2) {
    const got = Array.isArray(spec.target_files) ? spec.target_files.length : "missing";
    failValidation(`target_files is required and must have 1 to 2 items (got: ${got})`);
  }
}

function requestJson(urlStr, method, bodyStr = null, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const transport = url.protocol === "https:" ? https : http;
    const headers = {};
    if (bodyStr !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(bodyStr, "utf8");
    }

    const req = transport.request(
      url,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ statusCode: res.statusCode || 0, text });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (bodyStr !== null) req.write(bodyStr, "utf8");
    req.end();
  });
}

async function checkHealth(baseUrl) {
  try {
    const res = await requestJson(`${baseUrl}/health`, "GET", null, 3000);
    if (res.statusCode !== 200) return false;
    const data = JSON.parse(res.text);
    return data && data.status === "ok";
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function ensureBridgeRunning(baseUrl) {
  if (await checkHealth(baseUrl)) return;

  const serverPath = path.join(os.homedir(), ".dsh", "plugins", "dsh-neon-bridge", "bin", "server.mjs");
  if (!fs.existsSync(serverPath)) {
    console.error(`DSH bridge service unreachable at ${baseUrl} and server.mjs not found at ${serverPath}`);
    process.exit(3);
  }

  const child = spawn(process.execPath, [serverPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 15; i++) {
    await sleep(300);
    if (await checkHealth(baseUrl)) return;
  }

  console.error(`Timed out waiting for DSH bridge service at ${baseUrl}/health`);
  process.exit(4);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.specFile) {
    console.error("Usage: node dsh-client.mjs --spec <spec.json> [--out <result.json>] [--url <base_url>] [--timeout-sec <sec>]");
    process.exit(2);
  }
  if (!fs.existsSync(opts.specFile)) {
    console.error(`Spec file not found: ${opts.specFile}`);
    process.exit(2);
  }

  const rawBody = fs.readFileSync(opts.specFile, "utf8");
  let specObj;
  try {
    specObj = JSON.parse(rawBody);
  } catch (err) {
    failValidation(`Invalid JSON in SpecFile: ${err.message}`);
  }
  validateWishSpec(specObj);

  await ensureBridgeRunning(opts.baseUrl);

  const timeoutMs = Math.max(1000, opts.timeoutSec * 1000);
  const res = await requestJson(`${opts.baseUrl}/api/dsh-exec`, "POST", rawBody, timeoutMs);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    console.error(`DSH HTTP ${res.statusCode}: ${res.text}`);
    process.exit(1);
  }

  let formatted = res.text;
  try {
    formatted = JSON.stringify(JSON.parse(res.text), null, 2);
  } catch {
    // Keep raw text if already formatted
  }

  if (opts.outFile) {
    const outDir = path.dirname(opts.outFile);
    if (outDir && !fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(opts.outFile, formatted, "utf8");
  }

  console.log(formatted);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
