# Neon ↔ DSH Bridge (`neon-dsh-bridge`)

> [中文文档 (README.zh-CN.md)](./README.zh-CN.md)

A dual-layer closed-loop orchestration architecture connecting **Antigravity (Neon orchestrator)** with **DeepSeek Harness / DSH (Cordis execution plugin)** over a local HTTP contract (`127.0.0.1:3847`).

- **Neon (SOTA)**: Focuses strictly on deep research, intent compilation (`WishSpec`), human approval gating, and architectural final review (up to 2 `rework_delta` rejections).
- **DSH (`dsh-neon-bridge`)**: Handles workspace auto-creation/alignment, headless execution, watchdog idle+hard timeouts, exponential-backoff retries (`2s -> 4s -> 8s`), target-file disk pre-checks, `git_diff` size protection (`8000` chars / `200` lines), and stagnation circuit breaking.
- **Real-world efficiency**: In Extra High mode, a complete algorithm benchmark suite and long-form technical report were delivered end-to-end while consuming only ~2% of the SOTA model's weekly quota.

---

## Why Not MCP? (Advantages Over MCP Protocol)

Using a lightweight Skill + cross-platform CLI (`dsh-client.mjs`) + local HTTP bridge instead of wrapping DSH as an MCP Server provides 4 key advantages for long-running agent delegation:

| Dimension | This Architecture (Skill + `dsh-client.mjs` + HTTP) | Typical MCP Server Approach |
| :--- | :--- | :--- |
| **SOTA Polling Quota** | **Zero polling drain**: `dsh-client.mjs` holds a single long-lived call until DSH finishes all inner retries; the SOTA model wakes up **once** to read the final report | Long tasks hit MCP call timeouts or require `start` + `poll_status` loops, forcing the SOTA model to re-read full context on every poll |
| **Context Overhead** | **On-demand loading**: Skill instructions load only when triggered | MCP tool schemas are injected into every turn of the main conversation |
| **Local Pre-Flight Gate** | `dsh-client.mjs` validates `WishSpec` limits locally before any network call (exit code `10`) | Requires full protocol serialization and server round-trip |
| **Portability & Ops** | Zero external dependencies; auto-spawns `dsh-neon-bridge` in `detached` mode across Windows/macOS/Linux | Requires MCP SDK/transport maintenance and per-client MCP registration |

---

## Repository Structure

```text
neon-dsh-bridge/
├── dsh-plugin/              # DeepSeek Harness Cordis plugin (127.0.0.1:3847)
│   ├── bin/server.mjs       # Standalone HTTP daemon entry
│   ├── lib/
│   │   ├── index.js         # Cordis plugin entry (apply(ctx, config))
│   │   ├── server.js        # GET /health & POST /api/dsh-exec
│   │   ├── workspace.js     # Workspace creation, git/snapshot diffing & smart diff truncation
│   │   └── executor.js      # Inner loop, watchdog timeout, retry backoff, disk pre-check, circuit breaker
│   ├── cordis.patch.yml
│   └── package.json
├── antigravity-skill/       # Antigravity global skill (deepseek-harness-delegate)
│   ├── SKILL.md
│   ├── README.md
│   └── scripts/dsh-client.mjs
└── examples/
    ├── wish-spec.example.json
    └── rework-spec.example.json
```

---

## Quick Start

### 1. Install the DSH Plugin (`dsh-plugin/`)
Copy `dsh-plugin/` to `~/.dsh/plugins/dsh-neon-bridge/`:

```bash
# macOS / Linux
cp -r ./dsh-plugin ~/.dsh/plugins/dsh-neon-bridge
node ~/.dsh/plugins/dsh-neon-bridge/bin/server.mjs
```

```powershell
# Windows (PowerShell)
Copy-Item -Recurse .\dsh-plugin "$env:USERPROFILE\.dsh\plugins\dsh-neon-bridge"
node "$env:USERPROFILE\.dsh\plugins\dsh-neon-bridge\bin\server.mjs"
```

Verify health:

```bash
curl http://127.0.0.1:3847/health
# {"status":"ok"}
```

### 2. Install the Antigravity Skill (`antigravity-skill/`)
Copy `antigravity-skill/` to `~/.gemini/config/skills/deepseek-harness-delegate/`:

```bash
# macOS / Linux
cp -r ./antigravity-skill ~/.gemini/config/skills/deepseek-harness-delegate
```

```powershell
# Windows (PowerShell)
Copy-Item -Recurse .\antigravity-skill "$env:USERPROFILE\.gemini\config\skills\deepseek-harness-delegate"
```

Test the cross-platform client directly:

```bash
node ~/.gemini/config/skills/deepseek-harness-delegate/scripts/dsh-client.mjs --spec ./examples/wish-spec.example.json
```

Trigger it in any Antigravity workspace by saying **`用deepseek辅助你`** followed by your task.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DSH_NEON_HOST` | `127.0.0.1` | Bind host for the DSH HTTP bridge |
| `DSH_NEON_PORT` | `3847` | Bind port for the DSH HTTP bridge |
| `DSH_NEON_URL` | `http://127.0.0.1:3847` | Target URL used by `dsh-client.mjs` |
| `DSH_BIN` | `dsh` (auto-detected) | Optional explicit path to `dsh` / `dsh.cmd` |
| `DSH_IDLE_TIMEOUT_MS` | `120000` | Watchdog idle timeout (2 min without `stdout`/`stderr` triggers retry) |
| `DSH_HARD_TIMEOUT_MS` | `3600000` | Fallback hard total timeout per attempt (1 hour; `DSH_ATTEMPT_TIMEOUT_MS` supported as fallback) |
| `DEEPSEEK_API_KEY` | — | Configured in your local DSH environment |

---

## Related Projects

- [antigravity-paper-reader](https://github.com/ysq-991/antigravity-paper-reader) — Companion Antigravity plugin for paper reading and research workflows.

---

## License

MIT
