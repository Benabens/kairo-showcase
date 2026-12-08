/**
 * Paywall — Kairo sans plan gratuit (décision produit du 19/10/2026, docs/BILLING.md § Paywall).
 *
 * Deux interrupteurs, qui doivent dire la même chose :
 *  - la base : `kairo_config.paywall` (migration 140) — c'est LE verrou réel. Vrai : la RLS
 *    ferme toutes les tables d'un compte sans abonnement en cours, et les RPC qui enfilent un
 *    travail refusent. `kairo_has_access()` le dit au reste de l'app ;
 *  - l'app : `KAIRO_PAYWALL` (faux par défaut) — le middleware ne pose la question à la base
 *    (une requête de plus par page) et ne renvoie vers la page de paiement que s'il est vrai.
 * Le shell la pose toujours, en parallèle de ses lectures : le drapeau de la base suffit à
 * renvoyer un compte vers le paiement, même si celui de l'app est encore éteint.
 *
 * Module pur (pas d'import serveur) : le middleware (edge) s'en sert aussi.
 */

/** La page de paiement : là où arrive un compte connecté sans abonnement. */
export const PAYWALL_PATH = "/abonnement";

/**
 * Ce qui reste ouvert sans abonnement : la page de paiement, l'export des données du compte,
 * le paiement lui-même (Checkout, portail, webhook), les pages légales, l'aide, la connexion
 * et la déconnexion (`/auth`), le relais des erreurs d'écran. Le consentement OAuth du serveur MCP
 * (`/oauth`) dit lui-même « abonnement requis » et laisse refuser (le client reçoit `access_denied`
 * au lieu d'attendre) ; « Autoriser » y revérifie l'accès côté serveur (lib/oauth-consent.ts).
 */
export const PAYWALL_OPEN_PREFIXES = [
  PAYWALL_PATH,
  "/oauth",
  "/legal",
  "/fr/legal",
  "/aide",
  "/login",
  "/auth",
  "/api/billing",
  "/api/account",
  "/api/support",
  "/api/client-error",
  "/robots.txt",
] as const;

/** Vrai si le paywall est allumé côté app (`KAIRO_PAYWALL` = 1 / true / yes / on). */
export function paywallEnabled(raw: string | undefined = process.env.KAIRO_PAYWALL): boolean {
  return /^(1|true|yes|on)$/i.test((raw ?? "").trim());
}

export function paywallExempt(pathname: string): boolean {
  return PAYWALL_OPEN_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Ce que le middleware fait d'une requête : la laisser passer, renvoyer la page vers le
 * paiement, ou répondre 402 — une action serveur (POST) ou une route d'API attend une
 * réponse, pas une page HTML à la place.
 */
export function paywallVerdict(input: { path: string; method: string; hasAccess: boolean }): "pass" | "redirect" | "refuse" {
  if (input.hasAccess || paywallExempt(input.path)) return "pass";
  const page = (input.method === "GET" || input.method === "HEAD") && !input.path.startsWith("/api/");
  return page ? "redirect" : "refuse";
}

/** Message d'une requête refusée (402) : route d'API, action serveur, extension. */
export const SUBSCRIPTION_REQUIRED = "Abonnement requis\u00a0: abonne-toi sur Kairo pour continuer.";

/**
 * Ce que dit un écran quand une fonction lui est fermée faute d'abonnement (Courrier, Mon CV) :
 * jamais « quota », qui laisserait croire à une limite du mois (retour utilisateur du 26/10).
 */
export const PRO_ONLY = "Réservé à l'abonnement Pro";

/**
 * Un abonnement EN COURS — même règle que la base (`kairo_subscribed`, migration 140) et que
 * le worker (scoring/routing.py) : plan Pro ; actif, en essai ou en relance de paiement (Stripe
 * retente la carte, l'accès reste ouvert) ; période finie depuis moins de trois jours (un
 * webhook de renouvellement en retard ne coupe rien, une résiliation perdue n'ouvre pas
 * l'accès indéfiniment).
 */
export const ACTIVE_STATUSES: readonly string[] = ["active", "trialing", "past_due"];
export const PERIOD_GRACE_MS = 3 * 86_400_000;

export function subscriptionRunning(
  row: { plan: string | null; status: string | null; currentPeriodEnd: string | null } | null,
  now: Date = new Date(),
): boolean {
  if (!row || row.plan !== "pro" || !ACTIVE_STATUSES.includes(row.status ?? "")) return false;
  if (!row.currentPeriodEnd) return true;
  const ends = Date.parse(row.currentPeriodEnd);
  return Number.isNaN(ends) || ends > now.getTime() - PERIOD_GRACE_MS;
}

/**
 * Statuts Stripe d'un abonnement qui existe encore : un nouveau paiement serait un SECOND
 * abonnement (la route de paiement le refuse, 409). Il se règle dans le portail.
 */
export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ["active", "trialing", "past_due", "unpaid", "paused", "incomplete"];

/**
 * La réponse de `kairo_has_access()` telle que l'app la lit (middleware, shell, extension) : seul
 * un « non » explicite ferme. Une erreur (panne, migration absente) laisse passer : la base garde
 * le verrou (RLS), ce n'est ici que le choix de l'écran.
 */
export function accessFrom(answer: { data: unknown; error: unknown }): boolean {
  return Boolean(answer.error) || answer.data !== false;
}
