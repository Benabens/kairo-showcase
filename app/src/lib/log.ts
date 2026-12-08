/**
 * Journal structuré : une ligne JSON par événement, lisible dans les journaux Vercel
 * (filtrable par `event`, `level`) et par n'importe quel collecteur.
 *
 * Les champs sont des SCALAIRES seulement — pas d'objet, pas de tableau : on ne peut
 * donc pas y glisser par mégarde un dossier, un profil ou un corps de requête. Jamais
 * d'e-mail ni de réponse sensible : un compte se désigne par son `userId`.
 */
export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

const MAX_VALUE = 300;

/** Nom + message d'une erreur, bornés — jamais la pile ni l'objet entier. */
export function errorSummary(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "erreur inconnue");
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
}

export function logLine(level: LogLevel, event: string, fields: LogFields = {}, now: Date = new Date()): string {
  const line: Record<string, unknown> = { ts: now.toISOString(), level, event };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || key === "ts" || key === "level" || key === "event") continue;
    line[key] = typeof value === "string" && value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value;
  }
  return JSON.stringify(line);
}

export function logEvent(level: LogLevel, event: string, fields: LogFields = {}): void {
  const line = logLine(level, event, fields);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
