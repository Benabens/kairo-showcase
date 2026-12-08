/**
 * La boîte des comptes de la sentinelle : des adresses de réception Resend (docs/SENTINELLE.md
 * § Boîte mail), lues par l'API (`GET /emails/receiving`, `GET /emails/receiving/{id}`). On y
 * cherche l'e-mail de connexion envoyé par Supabase et on en tire le lien et le code. Ni le lien,
 * ni le code, ni l'adresse ne sortent de ce module autrement que vers le navigateur de la sentinelle.
 */

export interface ReceivedSummary {
  id: string;
  to: string[];
  from: string;
  created_at: string;
  subject: string;
}

export interface ReceivedEmail extends ReceivedSummary {
  html: string | null;
  text: string | null;
}

export interface LoginEmail {
  /** Le lien de connexion (avec son jeton). */
  link: string | null;
  /** Comment le lien se présente : `/auth/confirm` de l'app, `/verify` de Supabase, autre. */
  linkKind: "app-confirm" | "supabase-verify" | "other" | null;
  /** Le code à usage unique, s'il est dans l'e-mail (gabarit avec `{{ .Token }}`). */
  code: string | null;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };

function decodeEntities(s: string): string {
  return s.replace(/&(amp|quot|#39|lt|gt|nbsp);/g, (m) => ENTITIES[m] ?? m);
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => decodeEntities(m[1] ?? "").trim());
}

function kindOf(link: string, appOrigin: string): LoginEmail["linkKind"] {
  try {
    const u = new URL(link);
    if (u.origin === appOrigin && u.pathname.startsWith("/auth/")) return "app-confirm";
    if (u.pathname.includes("/auth/v1/verify")) return "supabase-verify";
    return "other";
  } catch {
    return null;
  }
}

/** Texte de l'e-mail sans balises ni adresses web (pour y trouver un code sans le confondre). */
function plain(email: Pick<ReceivedEmail, "html" | "text">): string {
  const raw = email.text ?? (email.html ?? "").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  return decodeEntities(raw)
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ");
}

export function parseLoginEmail(email: Pick<ReceivedEmail, "html" | "text">, appOrigin: string): LoginEmail {
  const links = hrefs(email.html ?? "").filter((h) => h.startsWith("https://") || h.startsWith("http://"));
  if (links.length === 0 && email.text) links.push(...[...email.text.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]));
  const ranked = [...links].sort((a, b) => score(b, appOrigin) - score(a, appOrigin));
  const link = ranked.find((l) => score(l, appOrigin) > 0) ?? null;

  const text = plain(email);
  // Un code de 6 à 10 chiffres, de préférence juste après le mot « code ».
  const near = /code[^0-9]{0,80}?(?<!\d)(\d{6,10})(?!\d)/i.exec(text);
  const any = /(?<![\d.,])(\d{6,10})(?![\d.,])/.exec(text);
  const code = near?.[1] ?? any?.[1] ?? null;
  return { link, linkKind: link ? kindOf(link, appOrigin) : null, code };
}

function score(link: string, appOrigin: string): number {
  const kind = kindOf(link, appOrigin);
  if (kind === "app-confirm") return 3;
  if (kind === "supabase-verify") return 2;
  return /token_hash=|[?&]token=|[?&]code=/.test(link) ? 1 : 0;
}

/** « Kairo <a@b.c> » → « a@b.c ». */
export function addressOf(recipient: string): string {
  return (/<([^>]+)>/.exec(recipient)?.[1] ?? recipient).trim().toLowerCase();
}

type FetchLike = typeof fetch;

export class ResendInbox {
  constructor(
    private readonly key: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly base = "https://api.resend.com",
  ) {}

  private async call<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      headers: { authorization: `Bearer ${this.key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Resend (lecture) a répondu ${res.status}`);
    return (await res.json()) as T;
  }

  async list(): Promise<ReceivedSummary[]> {
    const page = await this.call<{ data?: ReceivedSummary[] }>("/emails/receiving?limit=50");
    return Array.isArray(page.data) ? page.data : [];
  }

  async get(id: string): Promise<ReceivedEmail> {
    return this.call<ReceivedEmail>(`/emails/receiving/${encodeURIComponent(id)}`);
  }

  /**
   * Attend le premier e-mail reçu par `to` depuis `since` (5 s de marge d'horloge) ; null passé le délai.
   * `seen` : les identifiants déjà lus par ce passage (deux e-mails coup sur coup ne se confondent pas).
   */
  async waitFor(to: string, since: Date, timeoutMs: number, seen: Set<string>, pollMs = 3000): Promise<ReceivedEmail | null> {
    const deadline = Date.now() + timeoutMs;
    const want = to.toLowerCase();
    while (Date.now() < deadline) {
      const hit = (await this.list())
        .filter((m) => !seen.has(m.id))
        .filter((m) => m.to.some((t) => addressOf(t) === want))
        .filter((m) => Date.parse(m.created_at) >= since.getTime() - 5000)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
      if (hit) {
        seen.add(hit.id);
        return this.get(hit.id);
      }
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
    }
    return null;
  }
}
