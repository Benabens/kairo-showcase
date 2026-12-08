/**
 * Le gabarit commun des e-mails techniques (`templates.gen.ts`, généré par `emails/`, npm run
 * build) et son remplissage : `{{nom}}` reçoit la valeur échappée pour le HTML, `{{nom_html}}` du
 * HTML déjà rendu. Un emplacement sans valeur est une erreur : un e-mail ne part jamais avec une
 * accolade visible. Même contrat que `app/src/lib/mail/fill.ts` et `scraper/notify/render.py`.
 */
import { OPS_COPY, OPS_FRAGMENTS, OPS_HTML } from "./templates.gen.js";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`gabarit d'e-mail : emplacement sans valeur « ${key} »`);
    return key.endsWith("_html") ? value : escapeHtml(value);
  });
}

/** Une ligne d'un élément : du texte, ou un lien. */
export type Line = string | { href: string; text: string };

export interface OpsItem {
  label: string;
  lines: Line[];
}

export interface OpsContent {
  subject: string;
  /** Aperçu dans la liste de la boîte (par défaut : la phrase « pourquoi »). */
  preheader?: string;
  /** Petite mention à droite du logo (une date, une période). */
  aside: string;
  title: string;
  why: string;
  items?: OpsItem[];
  paragraphs?: string[];
  button?: { label: string; href: string };
  note: string;
}

export interface Rendered {
  subject: string;
  html: string;
  text: string;
}

export const RAILWAY_URL = OPS_COPY.railway;

export function opsMail(c: OpsContent): Rendered {
  const items = c.items ?? [];
  const paragraphs = c.paragraphs ?? [];
  const line = (l: Line) => (typeof l === "string" ? fillTemplate(OPS_FRAGMENTS.line, { text: l }) : fillTemplate(OPS_FRAGMENTS.link, l));
  const body = [
    ...items.map((it) => fillTemplate(OPS_FRAGMENTS.item, { label: it.label, lines_html: it.lines.map(line).join("") })),
    ...paragraphs.map((p) => fillTemplate(OPS_FRAGMENTS.para, { text: p })),
  ].join("");
  const html = fillTemplate(OPS_HTML, {
    preheader: c.preheader ?? c.why,
    aside: c.aside,
    title: c.title,
    why: c.why,
    body_html: body,
    button_html: c.button ? fillTemplate(OPS_FRAGMENTS.button, c.button) : "",
    note: c.note,
  });
  const text = [
    c.title,
    "",
    c.why,
    "",
    ...items.flatMap((it) => [it.label, ...it.lines.map((l) => `  ${typeof l === "string" ? l : `${l.text} : ${l.href}`}`), ""]),
    ...paragraphs.flatMap((p) => [p, ""]),
    ...(c.button ? [`${c.button.label} : ${c.button.href}`, ""] : []),
    c.note,
    OPS_COPY.footer,
  ].join("\n");
  return { subject: c.subject, html, text };
}
