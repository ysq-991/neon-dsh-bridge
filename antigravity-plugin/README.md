# Neon DSH Bridge (Antigravity Plugin)

Official Antigravity plugin bundle for [neon-dsh-bridge](https://github.com/ysq-991/neon-dsh-bridge).

## Included Customizations
- **Skill**: `deepseek-harness-delegate` — Compiles user intent into `WishSpec`, enforces a human approval gate, dispatches execution to local DeepSeek Harness (`http://127.0.0.1:3847/api/dsh-exec`) via cross-platform `dsh-client.mjs`, and performs architectural final review (up to 2 rejections).

## Prerequisite
Install and run `dsh-plugin/` from the repository at `~/.dsh/plugins/dsh-neon-bridge/`.
