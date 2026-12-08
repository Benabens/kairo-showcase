/**
 * Transport Streamable HTTP « dual-era » (module A, mcp/ARCHITECTURE.md § 13 A, doc `mcp/docs/http.md`).
 *
 * Un seul point `POST /mcp` sert :
 * - les requêtes **modernes** (2026-07-28 : `_meta` protocolVersion) directement par le moteur,
 *   sans état — en-têtes `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` vérifiés contre le corps ;
 * - les requêtes **legacy** (2025-11-25 et avant) par le transport du SDK, avec sessions en mémoire
 *   (élicitation legacy = requête serveur → client qui doit retrouver sa session).
 * Authentification : jeton porteur OAuth (Supabase Auth) vérifié par `resolveAuth`
 * (`src/auth/http/`), `401` + `WWW-Authenticate: Bearer resource_metadata=…` sinon, métadonnées
 * RFC 9728 sur `/.well-known/oauth-protected-resource/mcp`. Le reste du serveur ne dépend que de
 * `serveHttp` et de ces options.
 */
import { createServer } from "node:http";
import type { AuthResolver } from "../auth/principal.js";
import type { Engine } from "../core/engine.js";
import type { Logger } from "../observability/logger.js";
import { createHttpHandler } from "./http/handler.js";
import type { Icon } from "./http/icons.js";
import type { LegacySessionOptions } from "./http/legacy.js";
import type { TransportBinding } from "./types.js";

export interface HttpServeOptions {
  engine: Engine;
  port: number;
  host?: string;
  /** URL publique du point MCP (ex. https://mcp.kairocareer.app/mcp) = `resource` RFC 8707/9728. */
  publicUrl: URL;
  /**
   * Jeton porteur → compte (JWT Supabase vérifié par JWKS, liaison à la ressource, paywall :
   * `createHttpAuth(...).resolver`). Doit jeter `TokenError` (→ 401) pour un jeton absent ou refusé.
   */
  resolveAuth: AuthResolver;
  /** Origines admises (en-tête Origin, protection DNS rebinding). Origine absente = client hors navigateur, admis. */
  allowedOrigins: string[];
  /** Corps de requête max (octets). Défaut : 1 Mo. */
  maxBodyBytes?: number;
  /** Serveurs d'autorisation publiés dans les métadonnées RFC 9728 (`https://<ref>.supabase.co/auth/v1`). */
  authorizationServers: string[];
  /** En-têtes `Host` admis. Défaut : l'hôte de `publicUrl`. */
  allowedHosts?: string[];
  /** Portées publiées (`scopes_supported`, défi `scope=`) ; omises si vide. */
  scopes?: string[];
  /** Page publique de documentation (`resource_documentation` RFC 9728). */
  documentation?: string;
  /** Icônes servies (`/favicon.ico`…). Défaut : `mcp/public/` (`http/icons.ts`). */
  icons?: Map<string, Icon>;
  /**
   * Jeton de vérification du domaine donné par le portail d'OpenAI (variable `OPENAI_APPS_CHALLENGE`),
   * servi en texte brut sur `/.well-known/openai-apps-challenge`. Absent ou vide : 404.
   */
  openaiAppsChallenge?: string;
  legacySessions?: LegacySessionOptions;
  log?: Logger;
}

export async function serveHttp(opts: HttpServeOptions): Promise<TransportBinding & { port: number }> {
  const handler = createHttpHandler(opts);
  const server = createServer(handler.listener);
  // Délais : en-têtes en 15 s, requête entière en 5 min (un appel d'outil long reste possible en SSE).
  server.headersTimeout = 15_000;
  server.requestTimeout = 5 * 60_000;
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  const host = typeof addr === "object" && addr ? addr.address : (opts.host ?? "127.0.0.1");
  return {
    kind: "http",
    address: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    port,
    async close() {
      await handler.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
