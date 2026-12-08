/**
 * Définitions déclaratives des capacités MCP. Une capacité = UN fichier de
 * `src/capabilities/{tools,resources,prompts,apps}/` qui fait `export default defineX({...})`.
 * Le registre les découvre par dossier (core/registry.ts) : ajouter une capacité ne touche aucun
 * fichier partagé. Contrat détaillé : mcp/ARCHITECTURE.md § Registre.
 */
import type { z } from "zod";
import type { Ctx } from "./context.js";

export interface Icon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

/**
 * Indices de comportement d'un outil (spec MCP `ToolAnnotations`). Les quatre sont OBLIGATOIRES
 * ici (la spec les rend facultatifs, avec des défauts pessimistes) : chaque outil dit ce qu'il fait.
 */
export interface ToolAnnotations {
  /** N'écrit rien (lecture seule). */
  readOnlyHint: boolean;
  /** Peut effacer ou écraser (sens seulement si `readOnlyHint` est faux). */
  destructiveHint: boolean;
  /** Le rejouer avec les mêmes arguments n'a pas d'effet de plus. */
  idempotentHint: boolean;
  /** Touche un monde ouvert (web, tiers) — Kairo : faux, on ne lit que le compte. */
  openWorldHint: boolean;
}

/** Fraîcheur annoncée au client (`ttlMs` / `cacheScope`, SEP-2549). Kairo = données d'un compte → `private`. */
export interface CachePolicy {
  ttlMs: number;
  scope: "public" | "private";
}

export const DEFAULT_CACHE: CachePolicy = { ttlMs: 0, scope: "private" };

/** Complète la valeur d'un argument (prompt) ou d'une variable (modèle de ressource). ≤ 100 valeurs. */
export type Completer = (ctx: Ctx, value: string, context: Record<string, string>) => Promise<string[]>;

// ---------------------------------------------------------------- outils

export interface ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  readonly kind: "tool";
  /** snake_case français, unique : `^[a-z][a-z0-9_]{0,63}$`. */
  name: string;
  /** Titre affiché (FR). */
  title: string;
  /** Ce que le modèle lit pour choisir l'outil : quoi, quand, filtres. */
  description: string;
  input: I;
  /** Toujours déclaré : `structuredContent` est validé contre lui avant d'être envoyé. */
  output: O;
  annotations: ToolAnnotations;
  icons?: Icon[];
  /** `_meta` publié dans `tools/list` (les apps y ajoutent `ui.resourceUri` d'elles-mêmes). */
  meta?: Record<string, unknown>;
  /** Unités de quota prélevées avant l'appel (défaut 1). */
  cost?: number;
  /** Extension Tasks (module B) : l'outil peut-il rendre une tâche au lieu d'un résultat ? */
  taskSupport?: "forbidden" | "optional" | "required";
  /**
   * Transports qui servent l'outil (défaut : tous). Ailleurs, il n'est pas dans `tools/list` et un
   * appel direct rend `indisponible` avec `unavailable`, avant toute validation et tout quota (phase 9 :
   * `ajouter_capture`, stdio seulement).
   */
  transports?: ReadonlyArray<"stdio-session" | "http-bearer">;
  /** Message d'un appel hors de `transports` : quoi faire à la place, en français. */
  unavailable?: string;
  /**
   * Écriture « solo » : JAMAIS confirmée (ni question, ni argument `confirme`), quel que soit le
   * client. Réservé à une écriture du compte seul, sans effet ailleurs, que la personne fait en
   * agissant (noter sa réponse pendant une séance d'entraînement : 20 questions ≠ 20 accords), et
   * ANNULABLE (sortie à `annulation`). La valeur est la raison, écrite (le registre la vérifie).
   */
  solo?: string;
  /** Logique. Jette `KairoError` pour une erreur métier. Aucun effet de bord avant le dernier `ctx.input.elicit`. */
  run(ctx: Ctx, args: z.output<I>): Promise<z.input<O>>;
  /** Texte lisible (bloc `content`) tiré de la sortie validée. Jamais un id brut. */
  render(out: z.output<O>): string;
}

export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(def: Omit<ToolDefinition<I, O>, "kind">): ToolDefinition<I, O> {
  return { kind: "tool", ...def };
}

// ---------------------------------------------------------------- ressources

export type ResourceContents =
  | { uri: string; mimeType?: string; text: string; _meta?: Record<string, unknown> }
  | { uri: string; mimeType?: string; blob: string; _meta?: Record<string, unknown> };

interface ResourceCommon {
  name: string;
  title: string;
  description: string;
  mimeType: string;
  icons?: Icon[];
  /** Annotations MCP de ressource (`audience`, `priority`). */
  annotations?: { audience?: ("user" | "assistant")[]; priority?: number };
  cache?: CachePolicy;
  meta?: Record<string, unknown>;
}

/** Ressource à URI fixe (`kairo://profil`, …). */
export interface ResourceDefinition extends ResourceCommon {
  readonly kind: "resource";
  uri: string;
  read(ctx: Ctx): Promise<ResourceContents[]>;
}

/** Modèle de ressource RFC 6570 (`kairo://offres/{id}`). */
export interface ResourceTemplateDefinition<V extends z.ZodObject = z.ZodObject> extends ResourceCommon {
  readonly kind: "resource-template";
  uriTemplate: string;
  /** Valide et type les variables extraites de l'URI. */
  variables: V;
  complete?: Partial<Record<keyof z.output<V> & string, Completer>>;
  /** Instances listées dans `resources/list` (facultatif : sinon le modèle seul est publié). */
  list?(ctx: Ctx): Promise<{ uri: string; name: string; title?: string; description?: string }[]>;
  read(ctx: Ctx, vars: z.output<V>, uri: string): Promise<ResourceContents[]>;
}

export function defineResource(def: Omit<ResourceDefinition, "kind">): ResourceDefinition {
  return { kind: "resource", ...def };
}

export function defineResourceTemplate<V extends z.ZodObject>(
  def: Omit<ResourceTemplateDefinition<V>, "kind">,
): ResourceTemplateDefinition<V> {
  return { kind: "resource-template", ...def };
}

// ---------------------------------------------------------------- prompts

export type PromptMessage = {
  role: "user" | "assistant";
  content: { type: "text"; text: string } | { type: "resource"; resource: ResourceContents };
};

export interface PromptDefinition<A extends z.ZodObject = z.ZodObject> {
  readonly kind: "prompt";
  name: string;
  title: string;
  description: string;
  /** Arguments : objet plat de chaînes (contrainte MCP des prompts). */
  args: A;
  complete?: Partial<Record<keyof z.output<A> & string, Completer>>;
  icons?: Icon[];
  get(ctx: Ctx, args: z.output<A>): Promise<{ description?: string; messages: PromptMessage[] }>;
}

export function definePrompt<A extends z.ZodObject>(def: Omit<PromptDefinition<A>, "kind">): PromptDefinition<A> {
  return { kind: "prompt", ...def };
}

// ---------------------------------------------------------------- apps (MCP Apps, SEP-1865)

export const MCP_APP_MIME = "text/html;profile=mcp-app";

export interface AppDefinition {
  readonly kind: "app";
  /** `ui://kairo/<nom>` */
  uri: string;
  name: string;
  title: string;
  description: string;
  /** Outils qui s'affichent avec cette vue : le registre leur ajoute `_meta.ui.resourceUri`. */
  tools: string[];
  /** HTML autonome de la vue (bundle inline). */
  html(ctx: Ctx): Promise<string>;
  /** Domaines autorisés par la CSP de l'hôte (aucun par défaut). */
  csp?: { connectDomains?: string[]; resourceDomains?: string[] };
  prefersBorder?: boolean;
  /** `_meta` de plus sur le contenu de la vue (alias propres à un hôte, ex. `openai/widgetDomain`). */
  resourceMeta?: Record<string, unknown>;
  cache?: CachePolicy;
  /** `_meta` posé sur chaque outil lié (défaut : `{ ui: { resourceUri: uri } }`). */
  toolMeta?(uri: string): Record<string, unknown>;
}

export function defineApp(def: Omit<AppDefinition, "kind">): AppDefinition {
  return { kind: "app", ...def };
}

export type AnyCapability = ToolDefinition | ResourceDefinition | ResourceTemplateDefinition | PromptDefinition | AppDefinition;
