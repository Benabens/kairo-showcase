/**
 * Outils de test du transport HTTP (module A) : paire de clés ES256 et JWKS local (aucun réseau),
 * jetons « Supabase OAuth » signés, serveur HTTP réel sur un port libre, faux Supabase muni d'un
 * `rpc` (paywall, `rate_limit_hit`) sans toucher au faux partagé (`src/testing/fake-supabase.ts`,
 * étendu par le module B seulement, ARCHITECTURE.md § 2.1).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, type JWTVerifyGetKey, SignJWT } from "jose";
import { z } from "zod";
import { createHttpAuth } from "../../auth/http/resolver.js";
import { createTokenVerifier } from "../../auth/http/verify.js";
import { defineTool, type ToolAnnotations } from "../../core/capability.js";
import type { Engine } from "../../core/engine.js";
import type { Quota } from "../../core/quota.js";
import { fakeDb, registryOf, TEST_USER, testEngine } from "../../testing/context.js";
import { type HttpServeOptions, serveHttp } from "../http.js";

export const ISSUER = "https://ref-test.supabase.co/auth/v1";
export const PUBLIC_URL = new URL("https://mcp.test/mcp");
export const CLIENT_ID = "9f0c1e1a-3b8e-4f7a-9d55-0c8f2b6a1e11";

export interface Keys {
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  jwks: JWTVerifyGetKey;
  kid: string;
}

export async function makeKeys(kid = "kid-test"): Promise<Keys> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }), kid };
}

/**
 * Jeton d'accès tel que le serveur OAuth de Supabase l'émet (doc « Token security », 26/10/2026),
 * après le hook de la migration 187 (`role: kairo_mcp`, S3).
 */
export async function signToken(keys: Keys, claims: JWTPayload = {}, opts: { expiresIn?: number; iat?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const body: JWTPayload = {
    sub: TEST_USER,
    role: "kairo_mcp",
    aud: "authenticated",
    client_id: CLIENT_ID,
    iss: ISSUER,
    session_id: "5b3c9f7e-0000-4000-8000-000000000001",
    ...claims,
  };
  return new SignJWT(body)
    .setProtectedHeader({ alg: "ES256", kid: keys.kid, typ: "JWT" })
    .setIssuedAt(opts.iat ?? now)
    .setExpirationTime((opts.iat ?? now) + (opts.expiresIn ?? 3600))
    .sign(keys.privateKey);
}

export type RpcImpl = (name: string, args: unknown) => { data: unknown; error: { code?: string; message: string } | null };

/** Faux client du compte : le faux partagé + un `rpc` scripté. */
export function dbWithRpc(rpc: RpcImpl, calls: string[] = []): SupabaseClient {
  const base = fakeDb("2026-01-10");
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "rpc") {
        return async (name: string, args: unknown) => {
          calls.push(name);
          return rpc(name, args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const echo = defineTool({
  name: "echo",
  title: "Écho",
  description: "Renvoie son entrée et le compte.",
  input: z.object({ texte: z.string() }),
  output: z.object({ texte: z.string(), compte: z.string() }),
  annotations: READ,
  run: async (ctx, a) => ({ texte: a.texte, compte: ctx.user.userId }),
  render: (o) => o.texte,
});

export let confirmWrites = 0;
export const confirm = defineTool({
  name: "ajouter",
  title: "Ajouter",
  description: "Écrit après confirmation.",
  input: z.object({ quoi: z.string() }),
  output: z.object({ ajoute: z.boolean(), quoi: z.string() }),
  annotations: WRITE,
  async run(ctx, a) {
    const r = await ctx.input.elicit("confirmer", { message: `Ajouter ${a.quoi} ?`, schema: z.object({ ok: z.boolean() }) });
    if (r.action !== "accept" || !r.content.ok) return { ajoute: false, quoi: a.quoi };
    confirmWrites++;
    return { ajoute: true, quoi: a.quoi };
  },
  render: (o) => (o.ajoute ? `Ajouté : ${o.quoi}` : "Rien ajouté."),
});

export const progress = defineTool({
  name: "progres",
  title: "Progrès",
  description: "Signale sa progression.",
  input: z.object({}),
  output: z.object({ fini: z.boolean() }),
  annotations: READ,
  async run(ctx) {
    await ctx.progress(1, 2, "moitié");
    await ctx.progress(2, 2);
    return { fini: true };
  },
  render: () => "fini",
});

export async function httpTestEngine(opts: { stateKey?: Uint8Array; quota?: Quota } = {}): Promise<Engine> {
  return testEngine({ registry: registryOf([echo, confirm, progress]), stateKey: opts.stateKey, quota: opts.quota });
}

export interface TestServer {
  url: string;
  port: number;
  keys: Keys;
  rpcCalls: string[];
  token(claims?: JWTPayload): Promise<string>;
  close(): Promise<void>;
}

export async function startTestServer(
  opts: { engine?: Engine; stateKey?: Uint8Array; keys?: Keys; access?: boolean; rpc?: RpcImpl; over?: Partial<HttpServeOptions> } = {},
): Promise<TestServer> {
  const keys = opts.keys ?? (await makeKeys());
  const rpcCalls: string[] = [];
  const rpc: RpcImpl =
    opts.rpc ??
    ((name) => {
      if (name === "kairo_has_access") return { data: opts.access ?? true, error: null };
      if (name === "rate_limit_hit") return { data: [{ allowed: true, remaining: 10, retry_after_seconds: 0 }], error: null };
      return { data: null, error: { code: "PGRST202", message: "fonction inconnue" } };
    });
  const auth = createHttpAuth({
    verify: createTokenVerifier({ issuer: ISSUER, resource: PUBLIC_URL, keys: keys.jwks }),
    supabaseUrl: "https://ref-test.supabase.co",
    supabaseAnonKey: "anon",
    createDb: () => dbWithRpc(rpc, rpcCalls),
  });
  const engine = opts.engine ?? (await httpTestEngine({ stateKey: opts.stateKey }));
  const binding = await serveHttp({
    engine,
    port: 0,
    host: "127.0.0.1",
    publicUrl: PUBLIC_URL,
    resolveAuth: auth.resolver,
    allowedOrigins: ["https://app.kairocareer.app"],
    allowedHosts: ["127.0.0.1"],
    authorizationServers: [ISSUER],
    ...opts.over,
  });
  return {
    url: `http://127.0.0.1:${binding.port}/mcp`,
    port: binding.port,
    keys,
    rpcCalls,
    token: (claims) => signToken(keys, claims),
    close: () => binding.close(),
  };
}

export const MODERN = "2026-07-28";

export function modernBody(id: number, method: string, params: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": caps,
        "io.modelcontextprotocol/clientInfo": { name: "test-moderne", version: "0" },
        ...((params._meta as Record<string, unknown> | undefined) ?? {}),
      },
    },
  };
}

/** En-têtes conformes d'une requête moderne (Mcp-Name déduit du corps). */
export function modernHeaders(body: ReturnType<typeof modernBody>, token?: string): Record<string, string> {
  const p = body.params as Record<string, unknown>;
  const name =
    body.method === "resources/read" ? p.uri : body.method === "tools/call" || body.method === "prompts/get" ? p.name : undefined;
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MODERN,
    "mcp-method": body.method,
    ...(typeof name === "string" && { "mcp-name": name }),
    ...(token && { authorization: `Bearer ${token}` }),
  };
}

export async function post(url: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
}
