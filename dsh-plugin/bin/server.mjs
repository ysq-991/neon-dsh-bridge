#!/usr/bin/env node
import { startBridgeServer } from "../lib/server.js";

const { host, port } = await startBridgeServer();
console.log(`dsh-neon-bridge listening on http://${host}:${port}`);

const shutdown = () => process.exit(0);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
