# `deepseek-harness-delegate` 使用说明书（Neon ↔ DSH 双层闭环版）

本 Skill 实现了 **Antigravity（Neon 编排端）** 与 **DeepSeek Harness / DSH（Cordis 执行端）** 的双层闭环插件架构：

1. **Neon 极简意图编译**：Antigravity 将需求编译为结构化 `WishSpec`（单包 1 个子目标、`input_files <= 2`、`target_files` 1~2 个、`wish <= 500` 字）。
2. **人工审批卡点**：在投递执行前展示《极简审查卡片》向用户确认。
3. **投递本地 DSH 插件**：通过跨平台 `node dsh-client.mjs` 向 `http://127.0.0.1:3847`（`GET /health` + `POST /api/dsh-exec`）投递任务。
4. **DSH 自动建区与内循环自修**：支持空闲喂狗超时（`120s`）+ 兜底总超时（`3600s`）、`2s -> 4s -> 8s` 指数退避重试、未落盘防空转纠偏、`git_diff` 体积截断与停滞熔断（`stagnated`）。
5. **Neon 架构终审**：Antigravity 审阅结构化报告，最多发起 2 次 `rework_delta` 打回。

---

## 目录结构

- **Antigravity Skill 端**：`~/.gemini/config/skills/deepseek-harness-delegate/`
  - `SKILL.md`：触发条件（`用deepseek辅助你`）与双层闭环编排规范
  - `scripts/dsh-client.mjs`：跨平台零依赖 Node.js 客户端（本地硬校验 + 自动拉起 + `/api/dsh-exec`）
- **DSH Cordis 插件端**：`~/.dsh/plugins/dsh-neon-bridge/`
  - `lib/index.js` / `lib/server.js` / `lib/workspace.js` / `lib/executor.js` / `bin/server.mjs`

---

## 日常使用

1. 在任意工作区对话中直接说 **`用deepseek辅助你`** 并附上目标。
2. Antigravity 会先输出《极简审查卡片》请你审批确认。
3. 确认后由 `node dsh-client.mjs` 自动校验并投递至 `http://127.0.0.1:3847/api/dsh-exec`，DSH 完成后由 Antigravity 做最终架构终审并汇报结果。
