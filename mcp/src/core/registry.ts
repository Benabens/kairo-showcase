/**
 * Registre des capacités : découverte par dossier, validation au démarrage, accès par nom / URI.
 *
 *   src/capabilities/tools/*      → defineTool
 *   src/capabilities/resources/*  → defineResource | defineResourceTemplate
 *   src/capabilities/prompts/*    → definePrompt
 *   src/capabilities/apps/*       → defineApp
 *   src/extensions/*              → defineExtension
 *
 * Un fichier = une capacité (`export default`). Ignorés : `_*.ts` (aides privées au dossier),
 * `*.test.mts`, `*.d.ts`, tout ce qui n'est pas `.ts`/`.js`. Tout écart (nom en double, mauvais
 * dossier, annotations incohérentes, schéma non objet, app liée à un outil absent) fait échouer
 * le démarrage avec le chemin du fichier : jamais un serveur à moitié chargé.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UriTemplate } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import { z } from "zod";
import type {
  AnyCapability,
  AppDefinition,
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
  ToolDefinition,
} from "./capability.js";
import { CONFIRME } from "./confirmation.js";
import type { ProtocolExtension } from "./extension.js";
import { toJsonSchema } from "./schema.js";

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

export interface Registry {
  readonly tools: readonly ToolDefinition[];
  readonly resources: readonly ResourceDefinition[];
  readonly templates: readonly ResourceTemplateDefinition[];
  readonly prompts: readonly PromptDefinition[];
  readonly apps: readonly AppDefinition[];
  readonly extensions: readonly ProtocolExtension[];
  tool(name: string): ToolDefinition | undefined;
  prompt(name: string): PromptDefinition | undefined;
  resource(uri: string): ResourceDefinition | undefined;
  app(uri: string): AppDefinition | undefined;
  /** Modèle qui reconnaît `uri`, avec ses variables brutes. */
  matchTemplate(uri: string): { def: ResourceTemplateDefinition; vars: Record<string, string | string[]> } | undefined;
  template(uriTemplate: string): ResourceTemplateDefinition | undefined;
}

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

type Sourced<T> = { def: T; source: string };

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function checkSchemaObject(schema: unknown, what: string, source: string): void {
  if (!(schema instanceof z.ZodObject)) throw new RegistryError(`${source} : ${what} doit être un z.object(...).`);
  // Convertible en JSON Schema 2020-12 (jette sinon) : vérifié au démarrage, pas au premier appel.
  toJsonSchema(schema, "input");
  toJsonSchema(schema, "output");
}

function validateTool(t: ToolDefinition, source: string): void {
  if (!NAME.test(t.name)) throw new RegistryError(`${source} : nom d'outil invalide « ${t.name} » (snake_case, ${NAME}).`);
  if (!t.title?.trim() || !t.description?.trim()) throw new RegistryError(`${source} : titre et description obligatoires.`);
  const a = t.annotations;
  if (!a || [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint].some((v) => typeof v !== "boolean")) {
    throw new RegistryError(`${source} : les quatre annotations (readOnly/destructive/idempotent/openWorld) sont obligatoires.`);
  }
  if (a.readOnlyHint && a.destructiveHint) throw new RegistryError(`${source} : un outil en lecture seule ne peut pas être destructif.`);
  checkSchemaObject(t.input, "input", source);
  checkSchemaObject(t.output, "output", source);
  if (!a.readOnlyHint && CONFIRME in t.input.shape) {
    throw new RegistryError(`${source} : l'argument « ${CONFIRME} » est réservé au moteur (confirmation sans élicitation).`);
  }
  if (t.solo !== undefined) {
    // Une écriture sans confirmation se défait toujours : sinon elle se confirme comme les autres.
    if (a.readOnlyHint) throw new RegistryError(`${source} : « solo » ne vaut que pour une écriture.`);
    if (!("annulation" in t.output.shape)) throw new RegistryError(`${source} : une écriture « solo » rend toujours \`annulation\`.`);
    if (t.solo.trim().length < 20) throw new RegistryError(`${source} : « solo » exige sa raison, écrite.`);
  }
  if (typeof t.run !== "function" || typeof t.render !== "function") throw new RegistryError(`${source} : run() et render() obligatoires.`);
  if (t.cost !== undefined && (!Number.isFinite(t.cost) || t.cost < 0)) throw new RegistryError(`${source} : cost doit être ≥ 0.`);
}

/** Construit un registre à partir de définitions déjà chargées (tests, ou après découverte). */
export function buildRegistry(caps: Sourced<AnyCapability>[], exts: Sourced<ProtocolExtension>[] = []): Registry {
  const tools: ToolDefinition[] = [];
  const resources: ResourceDefinition[] = [];
  const templates: ResourceTemplateDefinition[] = [];
  const prompts: PromptDefinition[] = [];
  const apps: AppDefinition[] = [];
  const seen = new Map<string, string>();
  const claim = (key: string, source: string) => {
    const prev = seen.get(key);
    if (prev) throw new RegistryError(`${source} : « ${key} » est déjà déclaré par ${prev}.`);
    seen.set(key, source);
  };

  for (const { def, source } of caps) {
    switch (def.kind) {
      case "tool":
        validateTool(def, source);
        claim(`tool:${def.name}`, source);
        tools.push(def);
        break;
      case "resource":
        if (!/^[a-z][a-z0-9+.-]*:\/\//.test(def.uri) || def.uri.startsWith("ui://")) {
          throw new RegistryError(`${source} : URI de ressource invalide « ${def.uri} » (ui:// est réservé aux apps).`);
        }
        claim(`uri:${def.uri}`, source);
        resources.push(def);
        break;
      case "resource-template":
        checkSchemaObject(def.variables, "variables", source);
        new UriTemplate(def.uriTemplate); // jette si le modèle est mal formé
        claim(`template:${def.uriTemplate}`, source);
        templates.push(def);
        break;
      case "prompt":
        if (!NAME.test(def.name)) throw new RegistryError(`${source} : nom de prompt invalide « ${def.name} ».`);
        checkSchemaObject(def.args, "args", source);
        claim(`prompt:${def.name}`, source);
        prompts.push(def);
        break;
      case "app":
        if (!/^ui:\/\/kairo\/[a-z0-9][a-z0-9/_-]*$/.test(def.uri))
          throw new RegistryError(`${source} : une app vit sous ui://kairo/… (« ${def.uri} »).`);
        claim(`uri:${def.uri}`, source);
        apps.push(def);
        break;
      default:
        throw new RegistryError(`${source} : type de capacité inconnu.`);
    }
  }

  const extensions: ProtocolExtension[] = [];
  for (const { def, source } of exts) {
    if (def.kind !== "extension" || !/^[a-z0-9.-]+\/[a-z0-9._-]+$/i.test(def.id))
      throw new RegistryError(`${source} : extension invalide.`);
    claim(`ext:${def.id}`, source);
    for (const m of Object.keys(def.methods ?? {})) claim(`method:${m}`, source);
    extensions.push(def);
  }

  // Les apps se branchent sur leurs outils sans éditer le fichier de l'outil : `_meta` fusionné ici.
  const toolMeta = new Map<string, Record<string, unknown>>();
  for (const app of apps) {
    for (const name of app.tools) {
      if (!tools.some((t) => t.name === name)) throw new RegistryError(`app ${app.uri} : outil lié inconnu « ${name} ».`);
      if (toolMeta.has(name)) throw new RegistryError(`app ${app.uri} : l'outil « ${name} » a déjà une vue.`);
      toolMeta.set(name, app.toolMeta?.(app.uri) ?? { ui: { resourceUri: app.uri } });
    }
  }
  const linkedTools = tools.map((t) => (toolMeta.has(t.name) ? { ...t, meta: { ...t.meta, ...toolMeta.get(t.name) } } : t));

  // Ordre déterministe (spec 2026-07-28 : `tools/list` stable → cache de prompt du client).
  linkedTools.sort(byName);
  prompts.sort(byName);
  resources.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  templates.sort((a, b) => (a.uriTemplate < b.uriTemplate ? -1 : 1));
  apps.sort((a, b) => (a.uri < b.uri ? -1 : 1));
  extensions.sort((a, b) => (a.id < b.id ? -1 : 1));

  const compiled = templates.map((def) => ({ def, tpl: new UriTemplate(def.uriTemplate) }));
  return {
    tools: linkedTools,
    resources,
    templates,
    prompts,
    apps,
    extensions,
    tool: (name) => linkedTools.find((t) => t.name === name),
    prompt: (name) => prompts.find((p) => p.name === name),
    resource: (uri) => resources.find((r) => r.uri === uri),
    app: (uri) => apps.find((a) => a.uri === uri),
    template: (t) => templates.find((d) => d.uriTemplate === t),
    matchTemplate(uri) {
      for (const { def, tpl } of compiled) {
        const vars = tpl.match(uri);
        if (vars) return { def, vars };
      }
      return undefined;
    },
  };
}

const FOLDERS: { dir: string; kinds: string[] }[] = [
  { dir: "capabilities/tools", kinds: ["tool"] },
  { dir: "capabilities/resources", kinds: ["resource", "resource-template"] },
  { dir: "capabilities/prompts", kinds: ["prompt"] },
  { dir: "capabilities/apps", kinds: ["app"] },
  { dir: "extensions", kinds: ["extension"] },
];

/** Fichiers chargeables d'un dossier (tsx → .ts ; build → .js), triés. */
export function loadableFiles(names: string[]): string[] {
  return names.filter((n) => /^[a-z0-9][\w-]*\.(ts|js|mts|mjs)$/.test(n) && !/\.(test|spec)\./.test(n) && !n.endsWith(".d.ts")).sort();
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return loadableFiles(await readdir(dir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Découvre et valide toutes les capacités sous `srcRoot` (le dossier qui contient `capabilities/`,
 * soit `src/` sous tsx, soit `dist/` après build). Par défaut : le dossier de ce module, parent.
 */
export async function discoverRegistry(
  srcRoot: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
): Promise<Registry> {
  const caps: Sourced<AnyCapability>[] = [];
  const exts: Sourced<ProtocolExtension>[] = [];
  for (const { dir, kinds } of FOLDERS) {
    const abs = path.join(srcRoot, dir);
    for (const file of await listDir(abs)) {
      const source = `${dir}/${file}`;
      const mod = (await import(pathToFileURL(path.join(abs, file)).href)) as { default?: { kind?: string } };
      const def = mod.default;
      if (!def || typeof def.kind !== "string") throw new RegistryError(`${source} : pas d'export default defineX({...}).`);
      if (!kinds.includes(def.kind)) throw new RegistryError(`${source} : un « ${def.kind} » n'a rien à faire dans ${dir}/.`);
      if (def.kind === "extension") exts.push({ def: def as ProtocolExtension, source });
      else caps.push({ def: def as AnyCapability, source });
    }
  }
  return buildRegistry(caps, exts);
}
