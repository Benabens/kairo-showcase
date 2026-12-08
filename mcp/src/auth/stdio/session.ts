import { createClient } from "@supabase/supabase-js";
import type { KairoEnv } from "../../env.js";
import type { AuthContext } from "../principal.js";
import { createSessionKeeper, readSession, SessionError, type SessionKeeper, tokenSubject } from "./session-store.js";

/**
 * Compte du transport stdio : la session écrite par `npm run login` (clé anon + jeton du
 * compte, jamais service_role — toute lecture passe par la RLS, docs/TENANCY.md). Même contrainte
 * que le client navigateur de l'app (`app/src/lib/supabase.ts`) : le code d'aujourd'hui (stdio
 * local) est déjà celui de la version publique, où seul le résolveur change (jeton HTTP, 2A).
 *
 * Le renouvellement n'est PAS confié à supabase-js (`autoRefreshToken` faisait tourner le refresh
 * token dans chaque processus, et plusieurs processus sur le même fichier = session révoquée par
 * Supabase, 26/10) : le client prend son jeton du gardien partagé (`createSessionKeeper`).
 */
export async function openStdioSession(env: KairoEnv, opts: { fetch?: typeof fetch; marginMs?: number } = {}): Promise<AuthContext> {
  const stored = readSession(env.sessionFile);
  if (!stored) {
    throw new Error(`Aucune session Kairo dans ${env.sessionFile}. Lance d'abord : npm run login --prefix mcp (voir mcp/README.md).`);
  }
  const doFetch = opts.fetch ?? fetch;
  const keeper = createSessionKeeper({
    file: env.sessionFile,
    supabaseUrl: env.supabaseUrl,
    anonKey: env.supabaseAnonKey,
    fetch: doFetch,
    marginMs: opts.marginMs,
  });

  let userId: string;
  try {
    userId = await verifyUser(env, keeper, doFetch);
  } catch (err) {
    throw new Error(
      `Session Kairo invalide ou expirée (${err instanceof Error ? err.message : "compte absent"}). Relance npm run login --prefix mcp.`,
    );
  }

  let warned = false;
  const client = createClient(env.supabaseUrl, env.supabaseAnonKey, {
    accessToken: async () => {
      try {
        return await keeper.accessToken();
      } catch (err) {
        if (!(err instanceof SessionError)) throw err; // panne passagère : postgrest-js réessaie
        // Session refusée pour de bon : on envoie le dernier jeton DU COMPTE (expiré) ; PostgREST
        // répond 401 PGRST303 → `non_autorise` côté outil, sans relances inutiles.
        if (!warned) console.error(`[kairo-mcp] ${err.message}`);
        warned = true;
        const last = keeper.lastAccessToken;
        if (!last) throw err;
        return last;
      }
    },
    global: { fetch: doFetch },
  });
  return { principal: { userId, via: "stdio-session", scopes: [] }, db: client };
}

/** Le jeton (renouvelé si besoin) appartient à un compte existant : `GET /auth/v1/user`. */
async function verifyUser(env: KairoEnv, keeper: SessionKeeper, doFetch: typeof fetch): Promise<string> {
  const token = await keeper.accessToken();
  const res = await doFetch(`${env.supabaseUrl.replace(/\/$/, "")}/auth/v1/user`, {
    headers: { apikey: env.supabaseAnonKey, authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const user = (await res.json()) as { id?: unknown };
  if (typeof user.id !== "string" || user.id !== tokenSubject(token)) throw new Error("compte absent");
  return user.id;
}
