---
name: deepseek-harness-delegate
description: >-
  Activate this skill whenever the user says "用deepseek辅助你" (or similar
  requests to use DeepSeek as an assistant/executor), or when Antigravity (Neon)
  should compile high-level intent, enforce a human approval gate, dispatch
  execution to the local DeepSeek Harness (DSH) Cordis plugin over HTTP
  (`127.0.0.1:3847`), and perform architectural final review (up to 2 rejections).
---

# Antigravity (Neon) ↔ DeepSeek Harness (DSH) Closed-Loop Workflow

Neon (Antigravity / SOTA) handles **intent compilation**, **human approval gating**, and **architectural final review**. DSH (`dsh-neon-bridge` Cordis plugin on `http://127.0.0.1:3847`) handles **workspace alignment**, **code execution**, **watchdog idle+hard timeouts**, **exponential-backoff retries**, **target-file disk pre-checks**, and **stagnation circuit breaking**.

Neon MUST NOT call remote DeepSeek APIs directly or execute `dsh` CLI directly. All execution goes through `http://127.0.0.1:3847`.

## Step 1: Neon Intent Compilation & Hard Slimness (`WishSpec`)

Every `WishSpec` MUST obey these hard limits (enforced by `dsh-client.mjs` and DSH):
- **Single Subgoal Only**: Exactly 1 atomic subgoal per package (e.g. "write verification script" OR "write one section", never mixed).
- **`input_files`**: Required array, **max 2** relative paths of core reference files.
- **`target_files`**: Required array, **1 to 2** relative paths of files to create/modify.
- **`wish`**: Concise engineering instruction (**<= 500 chars**). Do NOT paste divergent ideas, multiple alternatives, or large raw text into `wish`; keep exploratory discussion in Antigravity chat with the user.
- **Auto-Splitting Rule**: If the user's request spans multiple stages, split it into sequential micro-tasks (`Step 1 -> Step 2`) in the **《极简审查卡片》**, and approve/dispatch ONLY the current single micro-task.

```json
{
  "task_id": "task-001",
  "mode": "wish_autonomous",
  "outer_loop_count": 0,
  "workspace": {
    "id": "ag-ws-id",
    "name": "project-name",
    "root_path": "/abs/path/to/project",
    "ensure_create": true
  },
  "input_files": ["src/ref.py"],
  "target_files": ["src/new_module.py"],
  "wish": "Concise single-subgoal engineering instruction (<= 500 chars).",
  "constraints": ["Non-negotiable architectural or safety constraints"],
  "verify_cmd": "python -m py_compile src/new_module.py",
  "max_inner_retries": 4
}
```

## Step 2: Human Approval Gate (《极简审查卡片》)

Before dispatching to DSH, present a concise **《极简审查卡片》** to the user showing:
- Current micro-task (and remaining `Step 2`, `Step 3` queue if auto-split)
- Target `workspace.root_path`, `input_files` (<=2), `target_files` (1-2)
- `wish` (<=500 chars), `constraints`, `verify_cmd`

Wait for explicit user approval before running Step 3.

## Step 3: Dispatch to Local DSH Plugin (Cross-Platform Node Client)

Send the spec to `http://127.0.0.1:3847/api/dsh-exec` via [dsh-client.mjs](./scripts/dsh-client.mjs):

```bash
node ~/.gemini/config/skills/deepseek-harness-delegate/scripts/dsh-client.mjs --spec <path_to_spec.json> --out <path_to_result.json>
```

- `dsh-client.mjs` validates `input_files`, `target_files`, and `wish` length locally before sending (exit code `10` on violation), checks `GET /health`, auto-starts `dsh-neon-bridge` cross-platform if needed, and waits for `ExecutionReport` JSON.
- Keep `wish` focused: for large multi-deliverable tasks, prefer splitting into sequential `WishSpec`s. DSH uses `DSH_IDLE_TIMEOUT_MS` (default `120000ms` watchdog) and `DSH_HARD_TIMEOUT_MS` (default `3600000ms` / 1 hour).

## Step 4: Neon Architectural Final Review (Max 2 Rejections)

Inspect ONLY the structured JSON response from DSH:
- `status`: `"success" | "failed" | "stagnated"`
- `inner_retries_used`, `changed_files`, `git_diff`, `verification`, `duration_ms`, `dsh_trace_id`

Decision rules:
1. **Stagnation Circuit Breaker**: If `status === "stagnated"`, stop immediately and report the exact `verification` failure and `dsh_trace_id` to the user.
2. **Outer Loop Limit**: Maximum 2 architectural rejections (`outer_loop_count` up to `2`). If `outer_loop_count >= 2` and still unsatisfactory or `failed`, stop and escalate to the user.
3. **Pass**: If `status === "success"` and `git_diff` + `verification` satisfy all constraints and architecture goals (inspecting `target_files` on disk only if `git_diff` was truncated), summarize the result and finish.
4. **Reject & Rework (`rework_delta`)**: If `outer_loop_count < 2` and architectural gaps remain, write a `ReworkSpec` (`mode: "rework_delta"`, `outer_loop_count: prev + 1`, `reject_reason: "<specific architectural reason>"`) and re-dispatch via `dsh-client.mjs`.
