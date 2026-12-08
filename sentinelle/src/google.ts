/**
 * « Continuer avec Google », vérifié sans jamais se connecter à Google : l'action serveur renvoie
 * vers `…supabase.co/auth/v1/authorize`, qui renvoie vers `accounts.google.com` ; on lit ces
 * deux adresses (client OAuth, adresse de retour, PKCE) et on s'arrête à l'écran de Google, sans
 * rien y saisir ni y cliquer. Règles de Google : aucune connexion automatisée, aucun défi contourné.
 */

export interface AuthorizeExpectations {
  appOrigin: string;
  supabaseOrigin: string | null;
  clientId: string | null;
  redirectUri: string | null;
}

export interface Check {
  ok: boolean;
  problems: string[];
  /** Ce qui a été lu (sans valeur secrète : un client OAuth et des adresses sont publics). */
  seen: Record<string, string | null>;
}

/** `supabaseAuthorize` : l'adresse `/auth/v1/authorize` (null si on ne l'a pas vue passer). */
export function checkGoogleRedirect(googleUrl: string, supabaseAuthorize: string | null, want: AuthorizeExpectations): Check {
  const problems: string[] = [];
  const seen: Check["seen"] = {};
  let g: URL;
  try {
    g = new URL(googleUrl);
  } catch {
    return { ok: false, problems: ["adresse de Google illisible"], seen };
  }
  seen.google_host = g.host;
  if (g.host !== "accounts.google.com") problems.push(`arrivée sur ${g.host} au lieu de accounts.google.com`);
  const clientId = g.searchParams.get("client_id");
  const redirectUri = g.searchParams.get("redirect_uri");
  seen.client_id = clientId;
  seen.redirect_uri = redirectUri;
  if (!clientId) problems.push("client_id absent");
  else if (want.clientId && clientId !== want.clientId) problems.push("client OAuth différent de celui attendu");
  if (!redirectUri) problems.push("redirect_uri absente");
  else if (want.redirectUri && redirectUri !== want.redirectUri) problems.push(`redirect_uri inattendue (${redirectUri})`);
  if (g.searchParams.get("response_type") !== "code") problems.push("response_type différent de code");

  if (supabaseAuthorize) {
    const s = new URL(supabaseAuthorize);
    seen.supabase_host = s.host;
    if (want.supabaseOrigin && s.origin !== want.supabaseOrigin) problems.push(`autorisation demandée à ${s.host}`);
    if (s.searchParams.get("provider") !== "google") problems.push("fournisseur différent de google");
    const back = s.searchParams.get("redirect_to");
    seen.redirect_to = back;
    if (back !== `${want.appOrigin}/auth/callback`)
      problems.push(`retour vers ${back ?? "(rien)"} au lieu de ${want.appOrigin}/auth/callback`);
    if (!s.searchParams.get("code_challenge")) problems.push("pas de code_challenge : le flux n'est pas en PKCE");
  } else {
    problems.push("l'étape /auth/v1/authorize de Supabase n'a pas été vue");
  }
  return { ok: problems.length === 0, problems, seen };
}

/**
 * Ce que montre l'écran de Google. On ne lit que le texte : « Kairo » (nom de l'écran de
 * consentement) attendu ; un écran qui refuse un navigateur automatisé n'est pas une panne de
 * Kairo (avertissement, jamais résolu à la main ni contourné).
 */
export function readGoogleScreen(text: string): "kairo" | "blocked" | "other" {
  if (/\bKairo\b/.test(text)) return "kairo";
  if (
    /(navigateur|browser).{0,60}(sécurisé|secure)|unusual traffic|trafic inhabituel|captcha|couldn.t sign you in|impossible de vous connecter/i.test(
      text,
    )
  ) {
    return "blocked";
  }
  return "other";
}
