/**
 * Identité affichée dans le pied de la sidebar — dérivée des données, jamais
 * en dur : la session (email, nom éventuel) et la table `profile` (intitulé).
 * Fonctions pures, testables sans React.
 */

/** Utilisateur de la session, tel que le layout serveur le transmet au store. */
export interface SessionUser {
  email: string | null;
  /** `user_metadata.full_name` / `name` si le fournisseur d'auth en donne un (magic link : rarement). */
  name: string | null;
}

/** Où se prépare et s'essaie une candidature : sur le Mac du propriétaire, ou dans le cloud. */
export type Venue = "local" | "cloud";
/** Tout compte sauf le propriétaire (`owner`, demandé à la base : `kairo_is_owner()`) passe par le cloud. */
export const venueOf = (state: { owner: boolean }): Venue => (state.owner ? "local" : "cloud");

/** Ce qui précède le premier séparateur (« , » « : » « — » « ( »), borné à `max` caractères. */
export function profileTagline(headline: string, max = 44): string {
  const first = headline.trim().split(/\s*(?:[,:;(—–]|\s-\s|\.\s)\s*/)[0]?.trim() ?? "";
  if (first === "") return "Profil de scoring à remplir";
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** Deux initiales : depuis le nom, sinon depuis la partie locale de l'email (« ada.lovelace » → « AL »). */
export function userInitials(user: SessionUser): string {
  const source = user.name?.trim() || user.email?.split("@")[0] || "";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return "K";
  const letters = parts.length >= 2 ? [parts[0][0], parts[1][0]] : [parts[0][0], parts[0][1] ?? ""];
  return letters.join("").toUpperCase();
}

/** Ligne principale : le nom si la session en porte un, sinon l'intitulé court du profil. */
export function userPrimaryLine(user: SessionUser, headline: string): string {
  return user.name?.trim() || profileTagline(headline);
}

/** Ligne secondaire : l'email de session (l'intitulé court si le nom occupe déjà la première ligne). */
export function userSecondaryLine(user: SessionUser, headline: string): string {
  if (user.name?.trim()) return user.email ?? profileTagline(headline);
  return user.email ?? "";
}
