/**
 * Qui peut entrer dans Kairo (docs/TENANCY.md § 7).
 *
 * Deux verrous, qui doivent dire la même chose :
 *  - la base : le trigger `kairo_signup_allowlist` ne laisse créer un compte autre que celui
 *    du propriétaire que si `kairo_config.signup_open` est vrai — c'est LE verrou réel ;
 *  - l'app : `KAIRO_SIGNUP_OPEN` (faux par défaut) — elle ne propose l'inscription et ne
 *    laisse entrer une session non propriétaire que s'il est vrai.
 * Drapeau faux = le Kairo d'avant : une seule adresse entre, celle de `ALLOWED_EMAIL`.
 *
 * Module pur (pas d'import serveur) : le middleware (edge) s'en sert aussi.
 */

/** Vrai si l'app est ouverte aux inscriptions (`KAIRO_SIGNUP_OPEN` = 1 / true / yes / on). */
export function signupOpen(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.KAIRO_SIGNUP_OPEN ?? "").trim());
}

/** Adresse du propriétaire (toujours admise, inscriptions ouvertes ou non). */
export function ownerEmail(): string {
  return (process.env.ALLOWED_EMAIL ?? "").trim().toLowerCase();
}

/**
 * Cette adresse peut-elle entrer ? Inscriptions ouvertes : oui. Fermées : le propriétaire
 * seulement — et personne si `ALLOWED_EMAIL` manque (refus par défaut).
 */
export function mayEnter(email: string | null | undefined): boolean {
  if (signupOpen()) return true;
  const owner = ownerEmail();
  return owner !== "" && (email ?? "").trim().toLowerCase() === owner;
}
