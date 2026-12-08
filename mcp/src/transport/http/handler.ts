/**
 * Routeur HTTP du serveur MCP Kairo (Node `http`, sans framework). Ordre des contrôles pour
 * chaque requête, du moins coûteux au plus coûteux, rien du compte avant l'authentification :
 *
 *   /healthz                        → 200 (sonde Railway, avant le contrôle de Host)
 *   Host hors liste                 → 403 (DNS rebinding)
 *   Origin présente et hors liste   → 403 (spec : « MUST respond with HTTP 403 »)
 *   /favicon.ico, /icon.svg, /icon-512.png → logo (public, cache long, CORS *)
 *   /.well-known/oauth-protected-resource[/mcp] → métadonnées RFC 9728 (publiques, CORS *)
 *   /.well-known/openai-apps-challenge → jeton de domaine d'OpenAI en texte brut (404 sans `OPENAI_APPS_CHALLENGE`)
 *   autre chemin que /mcp           → 404
 *   POST /mcp
 *     Content-Type ≠ JSON → 415 · corps > 1 Mo → 413 · JSON illisible → 400 -32700
 *     moderne (`_meta` protocolVersion) : en-têtes vs corps → 400 -32020 ; jeton (sauf
 *       `server/discover` anonyme) → 401 ; moteur sans état
 *     legacy : en-tête MCP-Protocol-Version moderne sans `_meta` → 400 -32020 ; jeton → 401 ;
 *       sessions SDK
 *   GET / DELETE /mcp : session legacy (`Mcp-Session-Id`) → SDK ; sinon 405 (2026-07-28 : plus de
 *     flux GET ni de DELETE de session)
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { bearerChallenge, metadataPath, resourceMetadata, WELL_KNOWN_PRM } from "../../auth/http/metadata.js";
import { bearerToken, isHttpAuthContext } from "../../auth/http/resolver.js";
import { TokenError } from "../../auth/http/verify.js";
import type { AuthContext } from "../../auth/principal.js";
import { JSONRPC, KairoError } from "../../core/errors.js";
import { META, MODERN_VERSIONS, missingMetaField } from "../../core/protocol.js";
import { type Logger, silentLogger } from "../../observability/logger.js";
import type { HttpServeOptions } from "../http.js";
import { gateEngine, SUBSCRIPTION_MESSAGE } from "./gate.js";
import { ICON_HEADERS, loadIcons } from "./icons.js";
import { createLegacySessions, type LegacySessions } from "./legacy.js";
import { type JsonRpcIncoming, precheckModern, serveModern } from "./modern.js";
import {
  BodyTooLarge,
  type Headers,
  header,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_PARSE_ERROR,
  readBody,
  sendEmpty,
  sendJson,
  sendMcpError,
  sendRpcError,
} from "./respond.js";

export const DEFAULT_MAX_BODY = 1024 * 1024;
export const OPENAI_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

export interface HttpHandler {
  listener(req: IncomingMessage, res: ServerResponse): void;
  readonly legacySessions: LegacySessions;
  close(): Promise<void>;
}

const EXPOSED = "Mcp-Session-Id, WWW-Authenticate, MCP-Protocol-Version";
const ALLOWED_REQ_HEADERS =
  "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isModernMessage(msg: unknown): boolean {
  return isRecord(msg) && isRecord(msg.params) && isRecord(msg.params._meta) && typeof msg.params._meta[META.protocolVersion] === "string";
}

/** Une entrée avec port (`hote:8080`) exige ce port ; sans port (`mcp.kairocareer.app`), tout port de cet hôte. */
export function hostAllowed(allowed: ReadonlySet<string>, rawHost: string | undefined): boolean {
  const host = (rawHost ?? "").toLowerCase();
  if (!host) return false;
  if (allowed.has(host)) return true;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
  return allowed.has(name);
}

export function createHttpHandler(opts: HttpServeOptions): HttpHandler {
  const log: Logger = opts.log ?? silentLogger;
  const engine = gateEngine(opts.engine);
  const legacy = createLegacySessions(engine, log, opts.legacySessions);
  const mcpPath = opts.publicUrl.pathname.replace(/\/+$/, "") || "/";
  const prmPaths = new Set([metadataPath(opts.publicUrl), WELL_KNOWN_PRM]);
  const allowedHosts = new Set((opts.allowedHosts ?? [opts.publicUrl.host]).map((h) => h.toLowerCase()));
  const allowedOrigins = new Set(opts.allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, "")));
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const prm = resourceMetadata({
    resource: opts.publicUrl,
    authorizationServers: opts.authorizationServers,
    scopes: opts.scopes,
    documentation: opts.documentation,
  });
  const icons = opts.icons ?? loadIcons();
  const challenge = opts.openaiAppsChallenge?.trim() || null;

  function corsFor(origin: string | undefined): Headers {
    if (!origin) return {};
    return { "access-control-allow-origin": origin, "access-control-expose-headers": EXPOSED, vary: "Origin" };
  }

  function unauthorized(res: ServerResponse, cors: Headers, err?: TokenError | KairoError): void {
    // Clés de vérification injoignables : panne réessayable, pas un jeton refusé.
    if (err instanceof TokenError && err.reason === "cles_indisponibles") {
      sendRpcError(res, 503, JSONRPC.KAIRO_UNAVAILABLE, "Kairo ne peut pas vérifier ta connexion pour l'instant, réessaie.", {
        headers: { ...cors, "retry-after": "5" },
      });
      return;
    }
    const presented = err instanceof TokenError ? err.reason !== "absent" : !!err;
    const challenge = bearerChallenge({
      resource: opts.publicUrl,
      scopes: opts.scopes,
      ...(presented && {
        error: "invalid_token" as const,
        description: err instanceof TokenError ? `token rejected: ${err.reason}` : "token rejected",
      }),
    });
    if (err instanceof TokenError && err.reason !== "absent") log.info("jeton refusé", { reason: err.reason });
    sendRpcError(res, 401, JSONRPC.KAIRO_UNAUTHORIZED, "Connexion à Kairo requise : autorise ce client MCP (OAuth).", {
      headers: { ...cors, "www-authenticate": challenge },
    });
  }

  async function authenticate(req: IncomingMessage, res: ServerResponse, cors: Headers): Promise<AuthContext | null> {
    try {
      return await opts.resolveAuth({ headers: req.headers as Record<string, string | string[] | undefined> });
    } catch (err) {
      if (err instanceof TokenError || (err instanceof KairoError && err.code === "non_autorise")) {
        unauthorized(res, cors, err);
        return null;
      }
      throw err;
    }
  }

  async function handlePost(req: IncomingMessage, res: ServerResponse, cors: Headers): Promise<void> {
    const type = (header(req, "content-type") ?? "").toLowerCase();
    if (!type.startsWith("application/json")) {
      return sendRpcError(res, 415, JSONRPC_INVALID_REQUEST, "Content-Type must be application/json.", { headers: cors });
    }
    let text: string;
    try {
      text = await readBody(req, maxBody);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        return sendRpcError(res, 413, JSONRPC_INVALID_REQUEST, `Request body too large (max ${maxBody} bytes).`, {
          headers: { ...cors, connection: "close" },
        });
      }
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return sendRpcError(res, 400, JSONRPC_PARSE_ERROR, "Parse error", { headers: cors });
    }

    if (isModernMessage(body)) {
      const msg = body as JsonRpcIncoming;
      if (!precheckModern(req, res, msg, cors)) return;
      // `server/discover` se sert sans compte (sonde de version) ; un jeton présenté est vérifié quand même.
      const anonymous = msg.method === "server/discover" && !bearerToken(req.headers);
      const auth = anonymous ? null : await authenticate(req, res, cors);
      if (!anonymous && !auth) return;
      return serveModern(engine, req, res, msg, auth, log, cors);
    }

    const headerVersion = header(req, "mcp-protocol-version");
    if (headerVersion && (MODERN_VERSIONS as readonly string[]).includes(headerVersion)) {
      // Requête 2026 (d'après l'en-tête) dont le corps n'a pas `_meta` protocolVersion : malformée
      // (basic › Per-request protocol fields : champ requis absent → -32602, HTTP 400). Suite de
      // conformance officielle, sep-2575-request-meta-invalid-* ; avant le 26/10 : -32020.
      const id = isRecord(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
      return sendMcpError(res, missingMetaField(META.protocolVersion), { id, headers: cors, status: 400 });
    }
    const auth = await authenticate(req, res, cors);
    if (!auth) return;
    // Une session legacy (mémoire de l'instance) ne s'ouvre que pour un compte qui a accès : sinon
    // des comptes gratuits pouvaient remplir le plafond global et évincer les sessions des abonnés (audit S10).
    if (!header(req, "mcp-session-id") && isHttpAuthContext(auth)) {
      let allowed = false;
      try {
        allowed = await auth.hasAccess();
      } catch {
        return sendRpcError(res, 503, -32014, "Kairo ne répond pas pour l'instant, réessaie dans un moment.", { headers: cors });
      }
      if (!allowed) return sendRpcError(res, 403, -32011, SUBSCRIPTION_MESSAGE, { headers: cors });
    }
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v as string);
    await legacy.handle(req, res, body, auth);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // En-têtes de sécurité sur TOUTES les réponses, SDK legacy et SSE compris (audit S14).
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("strict-transport-security", "max-age=31536000");
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      return sendJson(res, 200, { ok: true });
    }
    if (!hostAllowed(allowedHosts, header(req, "host"))) {
      return sendRpcError(res, 403, JSONRPC_INVALID_REQUEST, "Forbidden: Host not allowed.");
    }
    const rawOrigin = header(req, "origin");
    const origin = rawOrigin?.toLowerCase().replace(/\/+$/, "");
    const icon = icons.get(path);
    if (icon) {
      if (req.method !== "GET" && req.method !== "HEAD") return sendEmpty(res, 405, { allow: "GET, HEAD" });
      res.writeHead(200, { ...ICON_HEADERS, "content-type": icon.type, "content-length": String(icon.body.length) });
      res.end(req.method === "HEAD" ? undefined : icon.body);
      return;
    }
    if (prmPaths.has(path)) {
      // Document public : lisible depuis n'importe quelle origine (clients MCP dans un navigateur).
      const cors = { "access-control-allow-origin": "*" };
      if (req.method === "OPTIONS") return sendEmpty(res, 204, { ...cors, "access-control-allow-methods": "GET, OPTIONS" });
      if (req.method !== "GET" && req.method !== "HEAD") return sendEmpty(res, 405, { allow: "GET, OPTIONS", ...cors });
      return sendJson(res, 200, prm, { ...cors, "cache-control": "public, max-age=3600" });
    }
    if (path === OPENAI_CHALLENGE_PATH) {
      // Vérification du domaine par le portail d'OpenAI : le jeton seul, en texte brut (ni JSON ni liste).
      if (req.method !== "GET" && req.method !== "HEAD") return sendEmpty(res, 405, { allow: "GET, HEAD" });
      if (!challenge) return sendRpcError(res, 404, JSONRPC.METHOD_NOT_FOUND, "Not found.");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(challenge)),
        "cache-control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : challenge);
      return;
    }
    if (origin && !allowedOrigins.has(origin)) {
      log.info("origine refusée", { path });
      return sendRpcError(res, 403, JSONRPC_INVALID_REQUEST, "Forbidden: Origin not allowed.");
    }
    if (path !== mcpPath) return sendRpcError(res, 404, JSONRPC.METHOD_NOT_FOUND, "Not found.");
    const cors = corsFor(rawOrigin);

    switch (req.method) {
      case "OPTIONS":
        return sendEmpty(res, 204, {
          ...cors,
          "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
          "access-control-allow-headers": ALLOWED_REQ_HEADERS,
          "access-control-max-age": "600",
        });
      case "POST":
        return handlePost(req, res, cors);
      case "GET":
      case "DELETE": {
        if (!header(req, "mcp-session-id")) return sendEmpty(res, 405, { allow: "POST", ...cors });
        const auth = await authenticate(req, res, cors);
        if (!auth) return;
        for (const [k, v] of Object.entries(cors)) res.setHeader(k, v as string);
        return legacy.handle(req, res, undefined, auth);
      }
      default:
        return sendEmpty(res, 405, { allow: "POST, GET, DELETE, OPTIONS", ...cors });
    }
  }

  return {
    legacySessions: legacy,
    listener(req, res) {
      route(req, res).catch((err) => {
        log.error("transport http : requête en échec", { detail: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) sendRpcError(res, 500, JSONRPC.INTERNAL, "Erreur interne du serveur Kairo.");
        else res.end();
      });
    },
    close: () => legacy.close(),
  };
}
