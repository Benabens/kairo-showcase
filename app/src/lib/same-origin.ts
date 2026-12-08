/**
 * L'en-tête Origin (posé par le navigateur, non falsifiable depuis une page) désigne l'hôte servi :
 * une requête POST venue d'un autre site est refusée. Partagé par `/api/client-error` et `/lecture/<nom>`.
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
