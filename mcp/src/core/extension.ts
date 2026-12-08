/**
 * Extensions du protocole (spec 2026-07-28 : `capabilities.extensions`). Une extension = un
 * fichier de `src/extensions/` qui fait `export default defineExtension({...})`, découvert comme
 * les capacités. Elle peut ajouter des méthodes JSON-RPC (Tasks : `tasks/get|update|cancel`) et
 * prendre la main sur un `tools/call` (rendre une tâche au lieu d'un résultat) — seulement quand
 * le client a déclaré la même extension dans SES capacités.
 */
import type { ToolDefinition } from "./capability.js";
import type { Ctx } from "./context.js";
import type { Era } from "./protocol.js";

export type JsonObject = Record<string, unknown>;

export interface ToolCallInterception {
  ctx: Ctx;
  tool: ToolDefinition;
  /** Arguments déjà validés par `tool.input`. */
  args: unknown;
  /**
   * Exécute l'appel normal (élicitation exclue, quota déjà prélevé) et rend le `CallToolResult`
   * validé. Lié au `ctx` de la requête : pour une exécution en arrière-plan, l'extension fournit
   * son propre `AbortSignal` (ARCHITECTURE.md § Module B).
   */
  execute(signal?: AbortSignal): Promise<JsonObject>;
}

export interface ProtocolExtension {
  readonly kind: "extension";
  /** Identifiant préfixé (`io.modelcontextprotocol/tasks`). */
  id: string;
  /** Réglages publiés dans `capabilities.extensions[id]`. */
  settings: JsonObject;
  /** Ères où l'extension est active (Tasks 2026 : `["modern"]`). */
  eras: Era[];
  /** Méthodes ajoutées. Le moteur ajoute `resultType` / `_meta` ; elles rendent le corps du résultat. */
  methods?: Record<string, (ctx: Ctx, params: JsonObject) => Promise<JsonObject>>;
  /** Rend un résultat de remplacement (ex. `CreateTaskResult`), ou `undefined` pour laisser l'appel normal. */
  interceptToolCall?(call: ToolCallInterception): Promise<JsonObject | undefined>;
}

export function defineExtension(def: Omit<ProtocolExtension, "kind">): ProtocolExtension {
  return { kind: "extension", ...def };
}
