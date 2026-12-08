/**
 * Réseau › Chemins — brouillon d'un message court (20/10/2026). Logique pure, sans IA.
 *
 * Kairo n'envoie rien : il propose à qui écrire et un brouillon que la personne relit,
 * corrige et envoie elle-même. Le brouillon ne contient que ce que la recherche a prouvé
 * (le lien, une rencontre, une affinité, l'entreprise, l'intitulé de l'offre) : aucun
 * chiffre, aucune date, aucun fait ajouté. Formules non genrées (« on s'était parlé »,
 * « on a l'EPFL en commun ») : le prénom ne dit rien de la personne.
 *
 * À qui : la première personne du chemin, celle que tu connais. Au 1er degré on lui demande
 * un quart d'heure ; au-delà, de faire le lien avec la suivante. Sans chemin (`coldDraft`) : un
 * premier message à la personne de l'entreprise, qui dit ce que vous partagez s'il y a lieu.
 */
import type { AffinityItem, CompanyPath, PathPerson, PathResult } from "./paths";
import { isImportProof } from "./paths";
import { MET_PREPOSITION } from "./relations";
import type { ApplicationStatus } from "../types";

export interface DraftContext {
  /** L'entreprise telle que la personne la nomme (celle de l'offre ou de la recherche). */
  company: string;
  offerTitle: string | null;
  /** « entretien » : candidature en entretien ; « candidature » : une offre suivie ou à envoyer ; null : simple recherche. */
  stage: "entretien" | "candidature" | null;
  /** Vouvoiement ; par défaut selon le lien (carnet seul, simple connaissance). */
  formal?: boolean;
}

export interface Draft {
  to: PathPerson;
  formal: boolean;
  text: string;
}

const firstNameOf = (p: PathPerson) => p.firstName?.trim() || (p.nameKnown ? p.name.split(/\s+/)[0] : "");

/** Vouvoiement par défaut : la personne à qui tu écris n'est qu'un lien faible (carnet seul, simple connaissance). */
export function defaultFormal(path: CompanyPath): boolean {
  return path.people[0].strength === 1;
}

/** « On s'était parlé au forum EPFL » : la rencontre notée, sans le « rencontré·e ». */
function recall(p: PathPerson, formal: boolean): string | null {
  if (p.proof.kind === "import_linkedin") return formal ? "Nous sommes en contact sur LinkedIn" : "On est en contact sur LinkedIn";
  if (isImportProof(p.proof)) return null;
  if (p.proof.kind === "rencontre") {
    const where = p.how.replace(/^rencontré·e\s*:?\s*/, "").trim();
    if (!where) return null;
    // « au forum EPFL » se lit tel quel ; un lieu sans préposition (« interview SHS ») ne se rappelle pas.
    if (!MET_PREPOSITION.test(where)) return null;
    return formal ? `Nous nous étions parlé ${where}` : `On s'était parlé ${where}`;
  }
  return null;
}

/** « on a l'EPFL en commun » : l'article seulement devant un sigle d'école, sans deviner le genre ailleurs. */
function shared(affinities: AffinityItem[], formal: boolean): string | null {
  const a = affinities.find((x) => x.kind === "ecole" || x.kind === "employeur" || x.kind === "club");
  if (!a) return null;
  const withArticle = a.kind === "ecole" && /^[A-ZÉ]{2,}$/.test(a.name) ? `l'${a.name}` : a.name;
  return formal ? `nous avons ${withArticle} en commun` : `on a ${withArticle} en commun`;
}

function situation(ctx: DraftContext): string {
  const post = ctx.offerTitle?.trim() ? `, pour le poste « ${ctx.offerTitle.trim()} »` : "";
  if (ctx.stage === "entretien") return `J'ai bientôt un entretien chez ${ctx.company}${post}.`;
  if (ctx.stage === "candidature") return `Je postule chez ${ctx.company}${post}.`;
  return ctx.offerTitle?.trim() ? `Je m'intéresse au poste « ${ctx.offerTitle.trim()} » chez ${ctx.company}` : `Je m'intéresse à ${ctx.company}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function draftMessage(path: CompanyPath, ctx: DraftContext): Draft {
  const to = path.people[0];
  const formal = ctx.formal ?? defaultFormal(path);
  const name = firstNameOf(to);
  const hello = formal ? `Bonjour${name ? ` ${name}` : ""},` : `Salut${name ? ` ${name}` : ""},`;
  const bye = formal ? "Merci d'avance," : "Merci !";

  // Ce que vous partagez ne se dit qu'à la personne même (1er degré), pas à un intermédiaire.
  const opening = [recall(to, formal), path.degree === 1 ? shared(path.affinities, formal) : null].filter((s): s is string => Boolean(s));
  const intro = opening.length ? `${cap(opening.join(", et "))}. ` : "";
  const where = situation(ctx);

  let ask: string;
  const next = path.people[1];
  if (next) {
    const who = firstNameOf(next) || next.name;
    const there = path.end.orgKind === "école" ? `${who} y étudie` : `${who} travaille là-bas`;
    const at = path.people.length === 2 && path.end.relation === "current" ? there : `${who} pourrait m'aider à joindre quelqu'un chez ${ctx.company}`;
    ask = formal ? `${at} : pourriez-vous nous mettre en relation ?` : `${at} : est-ce que tu pourrais nous mettre en relation ?`;
  } else if (path.end.relation === "knows_someone") {
    ask = formal
      ? `Vous connaissez quelqu'un chez ${ctx.company} : pourriez-vous nous mettre en relation ?`
      : `Tu connais quelqu'un chez ${ctx.company} : est-ce que tu pourrais nous mettre en relation ?`;
  } else {
    return { to, formal, text: `${hello}\n${intro}${joined(where, askForChat(ctx, formal))}\n${bye}` };
  }
  // Une mise en relation : la situation est une phrase à elle seule (« Je m'intéresse à X. Sabrina y étudie : … »).
  return { to, formal, text: `${hello}\n${intro}${where.endsWith(".") ? where : `${where}.`} ${ask}\n${bye}` };
}

function askForChat(ctx: DraftContext, formal: boolean): string {
  if (ctx.stage === "entretien") {
    return formal ? "Auriez-vous un quart d'heure cette semaine pour me parler de l'équipe ?" : "Tu aurais un quart d'heure cette semaine pour me parler de l'équipe ?";
  }
  return formal ? "auriez-vous un quart d'heure pour me parler de votre expérience là-bas ?" : "tu aurais un quart d'heure pour me parler de ton expérience là-bas ?";
}

/** « Je m'intéresse à X : auriez-vous… » se lit d'un trait ; sinon deux phrases. */
const joined = (where: string, ask: string) => (where.endsWith(".") ? `${where} ${cap(ask)}` : `${where} : ${ask.charAt(0).toLowerCase()}${ask.slice(1)}`);

/**
 * Sans chemin : un premier message à la personne de l'entreprise elle-même (« écrire à quelqu'un de
 * l'EPFL »). Vouvoiement par défaut ; ce que vous partagez, s'il est prouvé ; rien d'autre.
 */
export function coldDraft(other: PathResult["others"][number], ctx: DraftContext): Draft {
  const to = other.person;
  const formal = ctx.formal ?? true;
  const name = firstNameOf(to);
  const hello = formal ? `Bonjour${name ? ` ${name}` : ""},` : `Salut${name ? ` ${name}` : ""},`;
  const bye = formal ? "Merci d'avance," : "Merci !";
  const common = shared(other.affinities, formal);
  const intro = `${formal ? "Je me permets de vous écrire" : "Je me permets de t'écrire"}${common ? ` : ${common}` : ""}. `;
  return { to, formal, text: `${hello}\n${intro}${joined(situation(ctx), askForChat(ctx, formal))}\n${bye}` };
}

/** L'étape dite dans le brouillon, d'après la candidature : jamais « je postule » avant d'avoir postulé. */
export function draftStage(status: ApplicationStatus | null | undefined): DraftContext["stage"] {
  if (status === "interview") return "entretien";
  if (status === "applied" || status === "followed_up" || status === "replied") return "candidature";
  return null;
}
