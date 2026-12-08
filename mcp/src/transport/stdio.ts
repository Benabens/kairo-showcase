import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { AuthContext } from "../auth/principal.js";
import type { Engine } from "../core/engine.js";
import { connectEngine } from "./sdk-bridge.js";
import type { TransportBinding } from "./types.js";

/**
 * stdio : un processus = un compte (la session locale de `npm run login`). Sert les clients
 * legacy (Claude Code, Claude Desktop : `initialize`) et modernes (2026-07-28 : `_meta` par
 * requête, sonde `server/discover`) sur le même canal.
 */
export async function serveStdio(engine: Engine, auth: AuthContext): Promise<TransportBinding> {
  const transport = new StdioServerTransport();
  const server = await connectEngine(transport, { engine, resolveAuth: async () => auth });
  return { kind: "stdio", address: "stdio", close: () => server.close() };
}
