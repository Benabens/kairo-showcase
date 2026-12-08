/**
 * Quota d'appels MCP par compte. Le moteur prélève `cost` unités avant chaque appel de capacité
 * (`tools/call`, `resources/read`, `prompts/get`) ; refus = `KairoError("quota_depasse")` avec
 * `retryAfterMs`. Les listes et `server/discover` ne coûtent rien.
 *
 * Deux adaptateurs aujourd'hui : `unlimitedQuota` et `tokenBucketQuota` (mémoire du processus :
 * garde-fou contre une boucle d'agent, suffisant en stdio). Phase 2A ajoute l'adaptateur partagé
 * entre instances (`rate_limit_hit('mcp_call')`, docs/ABUSE-LIMITS.md — migration à écrire et à
 * faire appliquer en prod : aucune règle `mcp_*` n'existe en base au 26/10).
 */
import { KairoError } from "./errors.js";

export interface Quota {
  /** Prélève `cost` unités pour `action` au nom de `userId`, ou jette `quota_depasse`. */
  take(userId: string, action: string, cost: number): Promise<void>;
}

export const unlimitedQuota: Quota = {
  async take() {},
};

export interface TokenBucketOptions {
  /** Unités max en réserve (rafale). */
  capacity: number;
  /** Unités rendues par seconde. */
  refillPerSecond: number;
  now?: () => number;
}

/** Seau à jetons par compte (toutes actions confondues), en mémoire du processus. */
export function tokenBucketQuota(opts: TokenBucketOptions): Quota {
  const now = opts.now ?? (() => Date.now());
  const buckets = new Map<string, { tokens: number; at: number }>();
  return {
    async take(userId, _action, cost) {
      const t = now();
      const b = buckets.get(userId) ?? { tokens: opts.capacity, at: t };
      b.tokens = Math.min(opts.capacity, b.tokens + ((t - b.at) / 1000) * opts.refillPerSecond);
      b.at = t;
      if (b.tokens < cost) {
        buckets.set(userId, b);
        const retryAfterMs = Math.ceil(((cost - b.tokens) / opts.refillPerSecond) * 1000);
        throw new KairoError("quota_depasse", `Trop d'appels à Kairo d'affilée : réessaie dans ${Math.ceil(retryAfterMs / 1000)} s.`, {
          retryAfterMs,
        });
      }
      b.tokens -= cost;
      buckets.set(userId, b);
    },
  };
}
