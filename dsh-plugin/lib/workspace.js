import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const IGNORE_DIRS = new Set([".git", "node_modules", ".dsh_workflow", "__pycache__", ".venv"]);

/**
 * Resolve and optionally create the target workspace directory, returning its DSH workspace ID.
 */
export function ensureWorkspace(workspaceSpec) {
  if (!workspaceSpec || typeof workspaceSpec.root_path !== "string" || !workspaceSpec.root_path.trim()) {
    throw new Error("workspace.root_path is required");
  }
  const rootPath = path.resolve(workspaceSpec.root_path);
  const exists = fs.existsSync(rootPath);
  if (!exists) {
    if (workspaceSpec.ensure_create) {
      fs.mkdirSync(rootPath, { recursive: true });
    } else {
      throw new Error(`Workspace does not exist and ensure_create is false: ${rootPath}`);
    }
  }
  const hash = crypto.createHash("sha1").update(rootPath.toLowerCase()).digest("hex").slice(0, 10);
  const dshWorkspaceId = workspaceSpec.id ? `dsh-${workspaceSpec.id}-${hash}` : `dsh-ws-${hash}`;
  return { rootPath, dshWorkspaceId };
}

/**
 * Snapshot file contents (relative path -> content/hash) for non-git workspaces.
 */
export function snapshotWorkspace(rootPath) {
  const map = new Map();
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 512 * 1024) continue;
          const rel = path.relative(rootPath, full).replace(/\\/g, "/");
          const buf = fs.readFileSync(full);
          map.set(rel, {
            hash: crypto.createHash("sha1").update(buf).digest("hex"),
            text: buf.toString("utf8"),
          });
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }
  walk(rootPath);
  return map;
}

/**
 * Compute changed_files and concise git_diff (uses git when available, otherwise snapshot diff).
 */
export async function computeWorkspaceDiff(rootPath, beforeSnap) {
  const hasGit = fs.existsSync(path.join(rootPath, ".git"));
  if (hasGit) {
    try {
      const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], { cwd: rootPath });
      const changedFiles = statusOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.slice(3).trim().replace(/^"|"$/g, "").replace(/\\/g, "/"));

      const { stdout: diffOut } = await execFileAsync("git", ["diff", "--no-color", "HEAD"], {
        cwd: rootPath,
        maxBuffer: 1024 * 1024,
      }).catch(() => ({ stdout: "" }));

      return {
        changedFiles,
        gitDiff: smartTruncateDiff(diffOut.trim(), changedFiles),
      };
    } catch {
      // Fall back to snapshot diff below
    }
  }

  const afterSnap = snapshotWorkspace(rootPath);
  const changedFiles = [];
  const diffChunks = [];

  for (const [rel, after] of afterSnap.entries()) {
    const before = beforeSnap.get(rel);
    if (!before) {
      changedFiles.push(rel);
      diffChunks.push(`+++ new file: ${rel}\n${truncateText(after.text, 800)}`);
    } else if (before.hash !== after.hash) {
      changedFiles.push(rel);
      diffChunks.push(`--- a/${rel}\n+++ b/${rel}\n${truncateText(after.text, 800)}`);
    }
  }
  for (const rel of beforeSnap.keys()) {
    if (!afterSnap.has(rel)) {
      changedFiles.push(rel);
      diffChunks.push(`--- deleted file: ${rel}`);
    }
  }

  const sortedChanged = changedFiles.sort();
  return {
    changedFiles: sortedChanged,
    gitDiff: smartTruncateDiff(diffChunks.join("\n\n"), sortedChanged),
  };
}

export function tailLines(text, maxLines = 30) {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= maxLines) return lines.join("\n").trim();
  return lines.slice(-maxLines).join("\n").trim();
}

export function smartTruncateDiff(diffText, changedFiles = [], maxChars = 8000, maxLines = 200) {
  if (!diffText) return "";
  const normalized = diffText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (normalized.length <= maxChars && lines.length <= maxLines) {
    return normalized;
  }

  const summaryHeader =
    changedFiles.length > 0 ? `[Changed files (${changedFiles.length}): ${changedFiles.join(", ")}]\n` : "";
  const marker = "\n... [DIFF TRUNCATED: full content written to disk, inspect target_files on demand] ...\n";

  const headLineCount = Math.min(80, Math.floor(maxLines * 0.4));
  const tailLineCount = Math.min(80, Math.floor(maxLines * 0.4));
  let head = lines.slice(0, headLineCount).join("\n");
  let tail = lines.slice(-tailLineCount).join("\n");

  const budget = Math.max(1000, maxChars - summaryHeader.length - marker.length);
  const halfBudget = Math.floor(budget / 2);
  if (head.length > halfBudget) head = head.slice(0, halfBudget);
  if (tail.length > halfBudget) tail = tail.slice(-halfBudget);

  return `${summaryHeader}${head}${marker}${tail}`;
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || "";
  return `${text.slice(0, maxChars)}\n... [truncated]`;
}
