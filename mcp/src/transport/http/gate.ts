/**
 * Garde du transport HTTP posée DEVANT le moteur (même `Engine`, `handle` enveloppé), pour les
 * deux chemins (moderne direct et legacy par le SDK) :
 *
 * - **paywall** (ARCHITECTURE.md § 7.2.5) : un compte sans accès reçoit `acces_inactif`
 *   sur toute méthode sauf `server/discover` — résultat `isError` pour `tools/call` (le modèle
 *   peut l'expliquer), erreur JSON-RPC -32011 ailleurs. Sans cette garde, la politique
 *   RESTRICTIVE `paywall` rendrait des listes vides en silence ;
 * - **compte courant** (`currentAuth`, AsyncLocalStorage) : l'adaptateur de quota partagé
 *   (`quota.ts`) appelle `rate_limit_hit` AVEC le client du compte de la requête, alors que le
 *   contrat `Quota.take(userId, …)` du socle ne lui passe pas ce client (demande au socle, § rapport).
 *
 * La version du protocole est vérifiée AVANT le paywall (-32022 reste -32022).
 * Depuis la phase 9, le stdio passe aussi par cette garde (`server.ts`, `auth/stdio/access.ts`) :
 * tout compte qui porte `hasAccess()` est gardé, quel que soit le transport.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isHttpAuthContext } from "../../auth/http/resolver.js";
import type { AuthContext } from "../../auth/principal.js";
import type { Engine } from "../../core/engine.js";
import { asKairoError, KairoError, NO_ACCESS_MESSAGE, toMcpError } from "../../core/errors.js";
import type { JsonObject } from "../../core/extension.js";
import { KAIRO_META, META, resolveClient } from "../../core/protocol.js";

export const currentAuth = new AsyncLocalStorage<AuthContext>();

export const SUBSCRIPTION_MESSAGE = NO_ACCESS_MESSAGE;

export function gateEngine(engine: Engine): Engine {
  return {
    registry: engine.registry,
    serverInfo: engine.serverInfo,
    instructions: engine.instructions,
    capabilities: () => engine.capabilities(),
    async handle(env) {
      if (env.method !== "server/discover" && isHttpAuthContext(env.auth)) {
        const client = resolveClient(env.params, env.legacy);
        let refusal: KairoError | null = null;
        try {
          if (!(await env.auth.hasAccess())) refusal = new KairoError("acces_inactif", SUBSCRIPTION_MESSAGE);
        } catch (err) {
          refusal = asKairoError(err);
        }
        if (refusal) {
          if (env.method !== "tools/call") throw toMcpError(refusal, client.era);
          const out: JsonObject = {
            content: [{ type: "text", text: refusal.message }],
            isError: true,
            _meta: {
              [KAIRO_META.error]: { code: refusal.code, retryable: refusal.retryable },
              ...(client.era === "modern" && { [META.serverInfo]: engine.serverInfo }),
            },
          };
          return client.era === "modern" ? { ...out, resultType: "complete" } : out;
        }
      }
      return env.auth ? currentAuth.run(env.auth, () => engine.handle(env)) : engine.handle(env);
    },
  };
}
