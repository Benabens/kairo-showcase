/**
 * Chemin legacy (2025-03-26 → 2025-11-25 : Claude Code, Claude Desktop, claude.ai aujourd'hui) :
 * `StreamableHTTPServerTransport` du SDK + `createSdkServer()` du socle, AVEC sessions en mémoire
 * (`Mcp-Session-Id`). L'élicitation legacy est une requête serveur → client envoyée sur le flux SSE
 * du POST en cours ; la réponse du client arrive par un AUTRE POST, qui doit retrouver la même
 * session : d'où l'état. Conséquence : **une seule instance** tant que les clients sont legacy
 * (`deploy/railway.json`, `docs/http.md`). Le chemin moderne, lui, est sans état.
 *
 * Sécurité des sessions (spec 2025-11-25, Security Best Practices › Session Hijacking) :
 * - une session appartient au compte qui l'a ouverte : chaque requête porte son propre jeton
 *   (vérifié avant d'arriver ici), et un `sub` différent de celui de l'ouverture reçoit `404`
 *   (comme une session inconnue : on ne confirme pas qu'elle existe) ;
 * - l'identifiant est un UUID v4 aléatoire, jamais une donnée du compte ;
 * - chaque requête de la session agit avec SON jeton (rafraîchi par le client), jamais celui de
 *   l'ouverture : l'`AuthContext` passe par `req.auth.extra`, requête par requête ;
 * - durée de vie bornée : 30 min sans requête, 20 sessions par compte, 1 000 au total (la plus
 *   ancienne cède la place).
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../../auth/principal.js";
import type { Engine } from "../../core/engine.js";
import { KairoError } from "../../core/errors.js";
import { type Logger, userTag } from "../../observability/logger.js";
import { createSdkServer } from "../sdk-bridge.js";
import { sendRpcError } from "./respond.js";

export interface LegacySessionOptions {
  /** Inactivité max d'une session (ms). */
  idleMs?: number;
  maxSessions?: number;
  maxPerUser?: number;
}

interface Session {
  id: string;
  userId: string;
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
}

const AUTH_KEY = "kairo";

/** `AuthContext` de la requête → `req.auth` du SDK (→ `extra.authInfo` dans le handler). */
function authInfoOf(auth: AuthContext & { token?: { exp: number } }): AuthInfo {
  return {
    token: "", // la valeur du jeton ne descend pas dans le SDK : seul le compte résolu y va
    clientId: auth.principal.clientId ?? "",
    scopes: [...auth.principal.scopes],
    ...(auth.token && { expiresAt: auth.token.exp }),
    extra: { [AUTH_KEY]: auth },
  };
}

export function authFromAuthInfo(authInfo: unknown): AuthContext {
  const auth = (authInfo as AuthInfo | undefined)?.extra?.[AUTH_KEY] as AuthContext | undefined;
  if (!auth) throw new KairoError("non_autorise", "Connexion à Kairo requise.");
  return auth;
}

export interface LegacySessions {
  handle(req: IncomingMessage, res: ServerResponse, body: unknown, auth: AuthContext): Promise<void>;
  readonly size: number;
  close(): Promise<void>;
}

export function createLegacySessions(engine: Engine, log: Logger, opts: LegacySessionOptions = {}, now = () => Date.now()): LegacySessions {
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const maxSessions = opts.maxSessions ?? 1000;
  const maxPerUser = opts.maxPerUser ?? 20;
  const sessions = new Map<string, Session>();

  function drop(id: string, why: string): void {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    log.debug("session legacy fermée", { why, user: userTag(s.userId) });
    void s.transport.close().catch(() => {});
  }

  function makeRoom(userId: string): void {
    const own = [...sessions.values()].filter((s) => s.userId === userId).sort((a, b) => a.lastSeen - b.lastSeen);
    while (own.length >= maxPerUser) drop((own.shift() as Session).id, "plafond_compte");
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
      if (oldest) drop(oldest.id, "plafond_global");
    }
  }

  const sweep = setInterval(
    () => {
      const t = now();
      for (const s of sessions.values()) if (t - s.lastSeen > idleMs) drop(s.id, "inactive");
    },
    Math.min(60_000, idleMs),
  );
  sweep.unref();

  async function open(req: IncomingMessage, res: ServerResponse, body: unknown, auth: AuthContext): Promise<void> {
    makeRoom(auth.principal.userId);
    const userId = auth.principal.userId;
    const server = createSdkServer({ engine, resolveAuth: async (hint) => authFromAuthInfo(hint.authInfo) });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { id, userId, transport, server, lastSeen: now() });
        log.debug("session legacy ouverte", { user: userTag(userId) });
      },
      // DELETE : le SDK ferme lui-même le transport après ce rappel.
      onsessionclosed: (id) => void sessions.delete(id),
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(Object.assign(req, { auth: authInfoOf(auth) }), res, body);
    // `initialize` refusé par le SDK (corps invalide…) : aucune session n'a été retenue.
    if (!transport.sessionId || !sessions.has(transport.sessionId)) await transport.close().catch(() => {});
  }

  return {
    get size() {
      return sessions.size;
    },
    async handle(req, res, body, auth) {
      const raw = req.headers["mcp-session-id"];
      const sid = Array.isArray(raw) ? undefined : raw;
      if (!sid) {
        if (req.method === "POST" && isInitializeRequest(body)) return open(req, res, body, auth);
        return sendRpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required (send initialize first).");
      }
      const s = sessions.get(sid);
      if (!s || s.userId !== auth.principal.userId) {
        // 2025-11-25 : session inconnue → 404, le client rouvre une session par `initialize`.
        return sendRpcError(res, 404, -32001, "Session not found");
      }
      s.lastSeen = now();
      await s.transport.handleRequest(Object.assign(req, { auth: authInfoOf(auth) }), res, body);
    },
    async close() {
      clearInterval(sweep);
      for (const id of [...sessions.keys()]) drop(id, "arret");
    },
  };
}
