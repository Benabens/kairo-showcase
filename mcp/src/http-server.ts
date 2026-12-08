#!/usr/bin/env node
/**
 * Point d'entrée HTTP (service Railway `kairo-mcp`, image `deploy/Dockerfile` :
 * `node dist/http-server.js`). Le stdio local (`dist/server.js`) est inchangé.
 *
 * Assemblage : variables vérifiées (refus de démarrer sinon, `transport/http/config.ts`) →
 * registre → quota (seau local + `rate_limit_hit` partagé) → moteur (clé de `requestState`
 * partagée) → vérificateur de jetons (JWKS Supabase) → `serveHttp`. Arrêt propre sur SIGTERM
 * (Railway envoie SIGTERM avant de couper).
 */
import { createHttpAuth } from "./auth/http/resolver.js";
import { createTokenVerifier } from "./auth/http/verify.js";
import { createKairoEngine, DOC_URL } from "./bootstrap.js";
import { tokenBucketQuota } from "./core/quota.js";
import { discoverRegistry } from "./core/registry.js";
import { captureFatal, flushErrors, initErrorTracking, teeSink } from "./observability/error-tracking.js";
import { createLogger } from "./observability/logger.js";
import { loadHttpConfig } from "./transport/http/config.js";
import { sharedRateLimitQuota } from "./transport/http/quota.js";
import { serveHttp } from "./transport/http.js";

async function main(): Promise<void> {
  // Sentry (projet kairo-mcp) : les lignes `error` du journal et les exceptions non rattrapées.
  initErrorTracking("kairo-mcp");
  const config = loadHttpConfig();
  const log = createLogger({ level: config.logLevel, base: { service: "kairo-mcp" }, sink: teeSink() });
  const registry = await discoverRegistry();
  const quota = sharedRateLimitQuota({ registry, local: tokenBucketQuota({ capacity: 120, refillPerSecond: 2 }), log });
  const engine = await createKairoEngine({ registry, quota, log, stateKey: config.stateKey });
  const auth = createHttpAuth({
    verify: createTokenVerifier({ issuer: config.issuer, resource: config.publicUrl, audience: config.audience }),
    supabaseUrl: config.supabaseUrl,
    supabaseAnonKey: config.supabaseAnonKey,
    dbProof: config.dbProof,
  });
  const binding = await serveHttp({
    engine,
    port: config.port,
    host: config.host,
    publicUrl: config.publicUrl,
    resolveAuth: auth.resolver,
    allowedOrigins: config.allowedOrigins,
    allowedHosts: config.allowedHosts,
    authorizationServers: [config.issuer],
    scopes: config.scopes,
    documentation: DOC_URL,
    openaiAppsChallenge: config.openaiAppsChallenge,
    log,
  });
  log.info("Kairo MCP (HTTP) prêt", {
    address: binding.address,
    resource: config.publicUrl.href,
    tools: registry.tools.length,
    audience: config.audience,
  });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("arrêt", { signal });
    binding.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

main().catch(async (err) => {
  console.error("[kairo-mcp] erreur au démarrage :", err instanceof Error ? err.message : err);
  captureFatal(err);
  await flushErrors();
  process.exit(1);
});
