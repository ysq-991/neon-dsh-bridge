# Neon ↔ DSH Bridge (`neon-dsh-bridge`)

> [English README](./README.md)

**Antigravity（Neon 编排端）** 与 **DeepSeek Harness / DSH（Cordis 执行端）** 的双层闭环协作架构。

核心目标：**让高成本 SOTA 模型只做思考、规划与终审，把写代码、跑测试、局部试错与自修全部下沉到本地 DeepSeek Harness (`dsh`)**，并通过硬约束、喂狗空闲超时、落盘前置检查、Diff 体积保护与停滞熔断避免空转和额度浪费。

> **实战效果**：在 Extra High 模式下，通过该桥接完成完整算法基准实验与长篇技术报告，主模型仅消耗约 **2%** 周额度。

---

## 为什么不用 MCP？（本方案相比 MCP 协议的优势）

把长耗时、重试密集的 Sub-Agent 执行交给本地 HTTP 桥接 + Skill（`dsh-client.mjs`），相比将其封装成 MCP Server 有 4 个核心工程优势：

| 对比维度 | 本方案（Skill + `dsh-client.mjs` + HTTP） | 传统 MCP Server 方案 |
| :--- | :--- | :--- |
| **主模型轮询额度损耗** | **零轮询损耗**：`node dsh-client.mjs` 单次阻塞等待完整内循环与自修结束，主模型只唤醒 1 次读精简报告 | 长任务易触发 MCP 调用超时，若拆成 `start` + `poll_status`，**每次轮询都要让 SOTA 主模型重读全量上下文**，严重烧额度 |
| **上下文常驻开销** | **按需加载**：Skill 平时不占工具列表，仅触发时加载 | MCP Tool Schema 每轮常驻注入系统上下文，增加无关对话的 Token 消耗 |
| **本地硬校验拦截** | 发送前由 `dsh-client.mjs` 本地拦截超标 `WishSpec`（退出码 `10`），零无效传输 | 必须经过 MCP 协议序列化与服务端校验往返 |
| **跨平台与运维复杂度** | 零第三方依赖，不依赖 MCP SDK / 客户端配置；支持 `detached` 自动拉起本地守护进程 | 需维护 MCP 传输层（stdio/SSE）、客户端注册配置与会话重连 |

---

## 一、 整体运行逻辑

```mermaid
flowchart TD
    U["用户提出需求（触发词：用deepseek辅助你）"] --> N1["1. Neon 意图编译：拆分为单一微任务 WishSpec"]
    N1 --> G["2. 人工审批卡点：展示《极简审查卡片》确认"]
    G -->|用户确认| C["3. node dsh-client.mjs 本地硬校验"]
    C -->|超标拦截退出码 10| N1
    C -->|校验通过| H{"GET /health"}
    H -->|未启动| S["跨平台后台拉起 dsh-neon-bridge (127.0.0.1:3847)"]
    S --> P["POST /api/dsh-exec"]
    H -->|已就绪| P

    subgraph DSH["DSH Cordis 执行端（dsh-neon-bridge）"]
        P --> W["4. 工作区对齐：ensure_create + 前置快照"]
        W --> L["5. 内循环 Attempt 0..max_inner_retries"]
        L --> M["调用 dsh headless（空闲喂狗 120s + 兜底 1h + 3次指数退避重试 2s/4s/8s）"]
        M --> D{"6. 落盘前置检查：target_files 存在且 changed_files 非空？"}
        D -->|否：未落盘| F1["跳过 verify_cmd，注入写文件强约束指令"]
        F1 --> L
        D -->|是：已落盘| V["7. 执行 verify_cmd（捕获最后 30 行输出 + Diff 智能截断）"]
        V -->|通过| OK["返回 status: success"]
        V -->|失败| B{"8. 停滞熔断：失败指纹是否与上一轮完全一致？"}
        B -->|是| STAG["立即熔断，返回 status: stagnated"]
        B -->|否且未超内循环上限| L
        B -->|耗尽内循环| FAIL["返回 status: failed"]
    end

    OK --> R["9. Neon 架构终审（最多打回 2 次）"]
    STAG --> ESC["立即停止并向用户汇报根因"]
    FAIL --> ESC
    R -->|通过| DONE["完成当前微任务 / 进入下一步"]
    R -->|发现架构缺口且 outer_loop_count < 2| RW["生成 rework_delta 返工包"]
    RW --> P
```

---

## 二、 各层职责与关键机制

### 1. Antigravity（Neon 编排端）
位于 `antigravity-skill/`（安装到 `~/.gemini/config/skills/deepseek-harness-delegate/`）：
- **意图编译与硬瘦身**：
  - 每次派发只允许包含 **1 个单一子目标**，多阶段任务必须在《极简审查卡片》中自动拆分为 `Step 1 -> Step 2`。
  - `input_files` 最多 2 个核心参考文件；`target_files` 限制为 1～2 个目标文件；`wish` 工程指令不超过 500 字。
- **人工审批卡点**：在发送 HTTP 请求前，必须先向用户展示《极简审查卡片》并获得确认。
- **跨平台本地前置校验（`dsh-client.mjs`）**：零外部依赖纯 Node.js 实现，发请求前校验 JSON 结构、`wish` 长度与文件数量上限，超标直接本地拦截（退出码 `10`）。
- **架构终审（最多 2 次打回）**：只审阅 DSH 返回的结构化 JSON（`status`、`changed_files`、`git_diff`、`verification`），不满意时发 `rework_delta`（`outer_loop_count` 最多到 `2`）；若返回 `stagnated` 则立即停止并上报。

### 2. DSH（Cordis 执行端：`dsh-neon-bridge`）
位于 `dsh-plugin/`（安装到 `~/.dsh/plugins/dsh-neon-bridge/`），监听 `http://127.0.0.1:3847`：
- **工作区自动对齐与 `git_diff` 体积保护（`workspace.js`）**：
  - 当 `ensure_create: true` 且目录不存在时自动创建工作区，并生成 `dsh_workspace_id`。
  - `git_diff` 上限为 **`8000` 字符或 `200` 行**，超出时保留变更摘要与头尾关键 Diff 并附带截断提示，保护 SOTA 主模型额度。
- **上下文保护（`executor.js`）**：
  - 在发给 DSH 的 Prompt 中明确禁止全量扫描历史目录或 `_archive/`，仅允许读取 `input_files` 中列出的文件。
- **双层超时喂狗 + 指数退避重试（`executor.js`）**：
  - **空闲超时（Watchdog）**：`DSH_IDLE_TIMEOUT_MS`（默认 `120000` ms / 2 分钟），只要 `dsh` 持续产生 `stdout`/`stderr` 流式输出就自动重置计时器；假死无输出时立即清理进程，并归类为瞬态异常交由 **3 次指数退避（`2s -> 4s -> 8s`）** 自动续跑。
  - **兜底总超时**：`DSH_HARD_TIMEOUT_MS`（默认 `3600000` ms / 1 小时）。
- **未落盘防空转纠偏（`executor.js`）**：
  - 每轮结束、**准备跑 `verify_cmd` 之前**，先校验磁盘上 `target_files` 是否存在且 `changed_files` 非空；尚未写盘时跳过 `verify_cmd` 并注入强约束写文件指令。
- **停滞熔断器（`executor.js`）**：
  - 对每次验证失败的 `(changed_files + git_diff + stdout_tail + stderr_tail)` 计算 SHA-1 指纹；连续两轮一致时立即熔断返回 `status: "stagnated"`。

---

## 三、 安装与使用

### 1. 安装 DSH 插件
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

### 2. 安装 Antigravity Skill
```bash
# macOS / Linux
cp -r ./antigravity-skill ~/.gemini/config/skills/deepseek-harness-delegate
```
```powershell
# Windows (PowerShell)
Copy-Item -Recurse .\antigravity-skill "$env:USERPROFILE\.gemini\config\skills\deepseek-harness-delegate"
```

在任意 Antigravity 工作区中说 **`用deepseek辅助你`** 即可触发整套闭环；若 `127.0.0.1:3847` 未提前启动，`dsh-client.mjs` 会跨平台自动后台拉起它。

---

## 四、 环境变量配置

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DSH_NEON_HOST` | `127.0.0.1` | DSH 本地 HTTP 服务监听地址 |
| `DSH_NEON_PORT` | `3847` | DSH 本地 HTTP 服务端口 |
| `DSH_NEON_URL` | `http://127.0.0.1:3847` | `dsh-client.mjs` 请求的目标地址 |
| `DSH_BIN` | 自动探测 `dsh` | 可选，显式指定 `dsh` / `dsh.cmd` 路径 |
| `DSH_IDLE_TIMEOUT_MS` | `120000` | 空闲喂狗超时（2 分钟无输出判定假死并触发重试） |
| `DSH_HARD_TIMEOUT_MS` | `3600000` | 单次尝试兜底总超时（1 小时，兼容 `DSH_ATTEMPT_TIMEOUT_MS`） |
| `DEEPSEEK_API_KEY` | — | 在本地 DSH 环境中配置的 API Key |

---

## 五、 相关项目

- [antigravity-paper-reader](https://github.com/ysq-991/antigravity-paper-reader) — 配套的 Antigravity 论文阅读与科研辅助插件。
