/**
 * Ce que fait un passage. Le cron tourne toutes les heures ; tout ce qui ne coûte rien tourne à
 * chaque passage. Les deux étapes qui envoient un e-mail de connexion (quota Resend : 100 par jour,
 * e-mails reçus compris, partagés avec les vrais comptes) tournent une fois toutes les
 * `emailEveryHours` heures, décalées l'une de l'autre. Les écrans de l'abonné (`pages`,
 * `wishlist`) tournent une fois toutes les `appEveryHours` heures (quota Supabase : chaque passage
 * lit huit écrans de données et ajoute ses requêtes aux journaux, docs/egress.md § Logs).
 * Une étape espacée rejoue UNE fois l'heure suivante après un premier échec (pour qu'un « 2 échecs
 * de suite » ne prenne pas 8 h) ; au-delà, la série est alertée et l'étape reprend son rythme. Un
 * plafond sur 24 h glissantes coupe tout envoi d'e-mail.
 */
import type { Config } from "./config.js";
import type { State } from "./state.js";
import type { StepId } from "./types.js";

export const ORDER: StepId[] = [
  "services",
  "crons",
  "landing",
  "google",
  "callback",
  "email-link",
  "email-code",
  "checkout",
  "pages",
  "wishlist",
];

export interface Plan {
  steps: StepId[];
  /** Raison d'une étape écartée de ce passage (affichée comme « skip »). */
  skipped: Partial<Record<StepId, string>>;
}

/** Les étapes espacées : leur rythme (heures) et leur décalage dans ce rythme (fraction). */
const SPACED: Partial<Record<StepId, { every: (cfg: Config) => number; offset: number; why: string }>> = {
  "email-link": { every: (cfg) => cfg.emailEveryHours, offset: 0, why: "e-mails de connexion" },
  "email-code": { every: (cfg) => cfg.emailEveryHours, offset: 0.5, why: "e-mails de connexion" },
  // Décalés d'un quart : jamais à la même heure que le lien (0 h, 4 h…) ni le code (2 h, 6 h…).
  pages: { every: (cfg) => cfg.appEveryHours, offset: 0.25, why: "quota Supabase" },
  wishlist: { every: (cfg) => cfg.appEveryHours, offset: 0.25, why: "quota Supabase" },
};

function due(cfg: Config, state: State, id: StepId, hourUtc: number): boolean {
  const spaced = SPACED[id];
  if (!spaced) return true;
  const every = spaced.every(cfg);
  const offset = Math.floor(spaced.offset * every);
  if (every <= 1 || hourUtc % every === offset % every) return true;
  const streak = state.streaks[id];
  return streak?.lastStatus === "fail" && streak.failures < cfg.failsBeforeAlert;
}

export function planRun(cfg: Config, state: State, now: Date): Plan {
  const hour = now.getUTCHours();
  const steps: StepId[] = [];
  const skipped: Plan["skipped"] = {};
  for (const id of ORDER) {
    if (cfg.only && !cfg.only.has(id)) continue;
    const spaced = SPACED[id];
    if (spaced && !cfg.only && !due(cfg, state, id, hour)) {
      skipped[id] = `pas à cette heure-ci (une fois toutes les ${spaced.every(cfg)} h, ${spaced.why})`;
      continue;
    }
    steps.push(id);
  }
  return { steps, skipped };
}
