import { startBridgeServer } from "./server.js";

export const name = "dsh-neon-bridge";

/**
 * Cordis plugin entry point for DeepSeek Harness.
 */
export function apply(ctx, config = {}) {
  let activeServer = null;

  ctx.on("ready", async () => {
    try {
      const started = await startBridgeServer(config);
      activeServer = started.server;
      ctx.logger?.("dsh-neon-bridge")?.info?.(
        `listening on http://${started.host}:${started.port}`
      );
    } catch (err) {
      ctx.logger?.("dsh-neon-bridge")?.error?.(
        `failed to start bridge server: ${err.message}`
      );
    }
  });

  ctx.on("dispose", () => {
    if (activeServer) {
      activeServer.close();
      activeServer = null;
    }
  });
}
