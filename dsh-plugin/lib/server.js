import http from "node:http";
import { executeDshTask } from "./executor.js";

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function validateSpec(spec) {
  if (!spec || typeof spec !== "object") return "Body must be a JSON object";
  if (typeof spec.task_id !== "string" || !spec.task_id.trim()) return "task_id is required";
  if (spec.mode !== "wish_autonomous" && spec.mode !== "rework_delta") {
    return "mode must be 'wish_autonomous' or 'rework_delta'";
  }
  if (!spec.workspace || typeof spec.workspace.root_path !== "string" || !spec.workspace.root_path.trim()) {
    return "workspace.root_path is required";
  }
  if (typeof spec.wish !== "string" || !spec.wish.trim()) return "wish is required";
  if (!Array.isArray(spec.input_files) || spec.input_files.length > 2) {
    return "input_files must be an array with at most 2 relative paths";
  }
  if (!Array.isArray(spec.target_files) || spec.target_files.length < 1 || spec.target_files.length > 2) {
    return "target_files must be an array with 1 to 2 relative paths";
  }
  return null;
}

/**
 * Start the DSH-Neon HTTP bridge server.
 */
export function startBridgeServer(config = {}) {
  const port = Number(process.env.DSH_NEON_PORT || config.port || 3847);
  const host = process.env.DSH_NEON_HOST || config.host || "127.0.0.1";

  const server = http.createServer(async (req, res) => {
    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && url === "/health") {
      return sendJson(res, 200, { status: "ok" });
    }

    if (req.method === "POST" && url === "/api/dsh-exec") {
      try {
        const spec = await readJsonBody(req);
        const validationError = validateSpec(spec);
        if (validationError) {
          return sendJson(res, 400, { error: validationError });
        }
        const result = await executeDshTask(spec, config);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 500, { error: err.message || String(err) });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  });

  return new Promise((resolve, reject) => {
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 60000;
    server.on("error", reject);
    server.listen(port, host, () => {
      resolve({ server, host, port });
    });
  });
}
