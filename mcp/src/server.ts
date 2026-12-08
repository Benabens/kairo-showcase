#!/usr/bin/env node
/**
 * Point d'entrée stdio (Claude Code / Claude Desktop en local : `node --env-file=mcp/.env mcp/dist/server.js`).
 * Même contrat qu'en v1 : variables KAIRO_SUPABASE_*, session de `npm run login`, stdio.
 */
import { withStdioAccessCheck } from "./auth/stdio/access.js";
import { openStdioSession } from "./auth/stdio/session.js";
import { createKairoEngine } from "./bootstrap.js";
import { loadEnv } from "./env.js";
import { gateEngine } from "./transport/http/gate.js";
import { serveStdio } from "./transport/stdio.js";

async function main(): Promise<void> {
  const env = loadEnv();
  // Paywall dit en clair, comme en HTTP (phase 9) : `gateEngine` lit `hasAccess()` sur le compte.
  const auth = withStdioAccessCheck(await openStdioSession(env));
  const engine = await createKairoEngine();
  await serveStdio(gateEngine(engine), auth);
  const r = engine.registry;
  console.error(
    `Kairo MCP (stdio) prêt — ${r.tools.length} outils, ${r.resources.length + r.templates.length} ressources, ${r.prompts.length} prompts, ${r.apps.length} apps.`,
  );
}

main().catch((err) => {
  console.error("[kairo-mcp] erreur au démarrage :", err instanceof Error ? err.message : err);
  process.exit(1);
});
