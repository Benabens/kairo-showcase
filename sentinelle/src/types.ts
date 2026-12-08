/**
 * Vocabulaire de la sentinelle (docs/SENTINELLE.md) : un PASSAGE (une exécution du cron) enchaîne
 * des ÉTAPES ; chaque étape rend un statut, une durée, une phrase et, en cas d'échec, une capture.
 */

/** ok : vérifié · fail : cassé · warn : à regarder, n'alerte pas · skip : pas à faire ce passage-ci. */
export type Status = "ok" | "fail" | "warn" | "skip";

export const STEP_IDS = [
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
  "history",
  "run",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export const STEP_LABELS: Record<StepId, string> = {
  services: "Services : app et MCP répondent",
  crons: "Crons Railway : horaires et créneaux",
  landing: "Landing → page de connexion",
  google: "Google : départ vers l'écran de Google",
  callback: "Retours d'authentification (codes invalides)",
  "email-link": "Connexion par lien (avec faux scanner)",
  "email-code": "Connexion par code",
  checkout: "Abonnement → Stripe Checkout (sans payer)",
  pages: "Parcours abonné : les écrans",
  wishlist: "Wishlist : ajouter puis retirer",
  history: "Historique en base",
  run: "Passage complet",
};

export interface StepResult {
  id: StepId;
  status: Status;
  /** Durée de l'étape entière, en millisecondes. */
  ms: number;
  /** Une phrase lisible par un humain. Jamais un lien de connexion, un code, un jeton ni une adresse. */
  detail: string;
  /** Temps mesurés à l'intérieur de l'étape (ms), ex. `inbox_ms`, `delivery_ms`. */
  metrics?: Record<string, number>;
  /** Capture de la page au moment de l'échec (jointe à l'e-mail d'alerte, jamais gardée). */
  screenshot?: Buffer;
  /** Adresse de la page au moment de l'échec, sans paramètres (jamais un jeton). */
  url?: string;
}

/** Un passage tel qu'il est gardé (état, base) : sans capture. */
export interface RunRecord {
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  steps: Array<Omit<StepResult, "screenshot">>;
  /** E-mails de connexion demandés par la sentinelle pendant ce passage (quota Resend). */
  loginEmails: number;
}

/** Les deux comptes de la sentinelle : sans abonnement (paywall, paiement) et abonné (parcours). */
export type AccountKey = "libre" | "abonne";
