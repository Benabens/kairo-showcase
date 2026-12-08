/**
 * Demander quelque chose à la personne au milieu d'un appel (élicitation), d'une seule façon
 * pour la capacité, quelle que soit l'ère du client :
 *
 *   const r = await ctx.input.elicit("confirmer", { message: "Ajouter à ta wishlist ?", schema: z.object({ ok: z.boolean() }) });
 *
 * - 2026-07-28 (MRTR) : la première exécution s'arrête sur `InputRequiredSignal`, le moteur rend
 *   un `InputRequiredResult` (`inputRequests` + `requestState` scellé) ; le client relance la même
 *   requête avec `inputResponses`, le moteur ré-exécute la capacité, et cette fois `elicit` rend
 *   la réponse.
 * - 2025-11-25 : le moteur envoie lui-même `elicitation/create` au client et ré-exécute.
 *
 * - Client SANS élicitation (certains agents…) : `argumentBroker` (core/confirmation.ts). La confirmation
 *   devient l'argument `confirme: true` ; sans lui, `elicit` jette `PreviewSignal` et le moteur rend
 *   un APERÇU (rien d'écrit). Une question à choix se répond par des arguments (`choix`).
 *
 * Conséquence, règle dure : **une capacité ne produit aucun effet de bord avant son dernier
 * `elicit`** (elle peut être exécutée plusieurs fois jusqu'à ce point). Les écritures viennent après.
 */
import type { z } from "zod";
import { toElicitationSchema } from "./schema.js";

export type ElicitAnswer<T> = { action: "accept"; content: T } | { action: "decline" } | { action: "cancel" };

/** Une ligne de l'aperçu d'une écriture : quoi, avant → après (textes lisibles, jamais un id). */
export interface Changement {
  objet: string;
  avant: string | null;
  apres: string | null;
}

/** Une réponse possible à une question, quand le client ne sait pas la poser : les arguments à ajouter. */
export interface Choix {
  libelle: string;
  arguments: Record<string, unknown>;
}

export interface ElicitSpec<S extends z.ZodObject> {
  message: string;
  /** Objet plat de primitives (string, number, boolean, enum) — contrainte de la spec. */
  schema: S;
  /**
   * Cette question EST la confirmation d'une écriture. `accepte` = la réponse que vaut, pour un
   * client sans élicitation, l'argument `confirme: true` (accord donné dans la conversation).
   */
  confirmation?: { accepte: z.input<S> };
  /** Aperçu structuré de l'écriture (client sans élicitation) : avant → après, ligne par ligne. */
  apercu?: Changement[];
  /** Question à choix : chaque réponse possible et les arguments qui la donnent (client sans élicitation). */
  choix?: Choix[];
}

export interface InputBroker {
  elicit<S extends z.ZodObject>(key: string, spec: ElicitSpec<S>): Promise<ElicitAnswer<z.output<S>>>;
}

export interface ElicitRequest {
  method: "elicitation/create";
  params: { mode: "form"; message: string; requestedSchema: Record<string, unknown> };
}

/** Jeté par `elicit` quand la réponse manque : le moteur l'attrape, jamais la capacité. */
export class InputRequiredSignal extends Error {
  constructor(
    readonly key: string,
    readonly request: ElicitRequest,
  ) {
    super(`input required: ${key}`);
    this.name = "InputRequiredSignal";
  }
}

/**
 * Jeté par `argumentBroker` (client sans élicitation) : la question ne peut pas être posée, le
 * moteur rend à la place un aperçu (`apercu`, confirmation sans `confirme: true`) ou la question
 * avec ses choix (`question`). Rien n'a été écrit : la capacité s'arrête à son `elicit`.
 */
export class PreviewSignal extends Error {
  constructor(
    readonly key: string,
    readonly kind: "apercu" | "question",
    readonly question: string,
    readonly changements: readonly Changement[],
    readonly choix: readonly Choix[],
  ) {
    super(`preview: ${key}`);
    this.name = "PreviewSignal";
  }
}

const KEY = /^[a-z][a-z0-9_]{0,63}$/;

function checkKey(key: string): void {
  if (!KEY.test(key)) throw new Error(`Clé d'élicitation invalide : « ${key} » (snake_case).`);
}

/**
 * Broker d'un client SANS élicitation. `confirmed` = l'appel porte `confirme: true` : la
 * confirmation d'une écriture vaut alors `spec.confirmation.accepte` (rien d'autre n'est coché
 * pour la personne). Sans lui, ou pour toute autre question : `PreviewSignal`, jamais une réponse
 * inventée.
 */
export function argumentBroker(confirmed: boolean): InputBroker {
  return {
    async elicit(key, spec) {
      checkKey(key);
      if (spec.confirmation) {
        if (confirmed) {
          const parsed = spec.schema.safeParse(spec.confirmation.accepte);
          if (parsed.success) return { action: "accept", content: parsed.data };
        }
        throw new PreviewSignal(key, "apercu", spec.message, spec.apercu ?? [], []);
      }
      throw new PreviewSignal(key, "question", spec.message, [], spec.choix ?? []);
    },
  };
}

/** Broker sur un jeu de réponses déjà obtenues (tours précédents). Réponse invalide = redemandée. */
export function answersBroker(answers: Record<string, unknown>): InputBroker {
  return {
    async elicit(key, spec) {
      checkKey(key);
      const raw = answers[key] as { action?: unknown; content?: unknown } | undefined;
      if (raw && (raw.action === "decline" || raw.action === "cancel")) return { action: raw.action };
      if (raw && raw.action === "accept") {
        const parsed = spec.schema.safeParse(raw.content ?? {});
        if (parsed.success) return { action: "accept", content: parsed.data };
      }
      throw new InputRequiredSignal(key, {
        method: "elicitation/create",
        params: { mode: "form", message: spec.message, requestedSchema: toElicitationSchema(spec.schema) },
      });
    },
  };
}
