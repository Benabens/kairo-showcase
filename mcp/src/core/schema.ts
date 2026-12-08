/**
 * Zod → JSON Schema **2020-12** (le dialecte de MCP, explicite depuis 2025-11-25 et élargi en
 * 2026-07-28, SEP-2106). Le `McpServer` du SDK 1.32 produit du draft-7 : c'est une des raisons
 * pour lesquelles le moteur publie lui-même `tools/list` au lieu de passer par `registerTool`.
 */
import { z } from "zod";

export const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";

export type JsonSchema = Record<string, unknown> & { type?: string | string[] };

const cache = new WeakMap<z.ZodType, { input?: JsonSchema; output?: JsonSchema }>();

/**
 * `io: "input"` pour ce que le client envoie (arguments d'outil, de prompt) : les champs à défaut
 * restent facultatifs. `io: "output"` pour ce que le serveur renvoie (`outputSchema`).
 * Un type non représentable (date JS, fonction…) jette : on le voit au démarrage, pas chez le client.
 */
export function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  const hit = cache.get(schema)?.[io];
  if (hit) return hit;
  const out = z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "throw" }) as JsonSchema;
  out.$schema = JSON_SCHEMA_2020_12;
  cache.set(schema, { ...cache.get(schema), [io]: out });
  return out;
}

/**
 * Schéma demandé à l'élicitation (`requestedSchema`) : la spec n'admet qu'un objet plat de
 * primitives, sans `$schema` ni `additionalProperties`. Vérifié ici pour échouer tôt.
 */
export function toElicitationSchema(schema: z.ZodObject): JsonSchema {
  const full = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input", unrepresentable: "throw" }) as JsonSchema;
  const properties = (full.properties ?? {}) as Record<string, JsonSchema>;
  for (const [k, p] of Object.entries(properties)) {
    const t = p.type;
    const primitive = t === "string" || t === "number" || t === "integer" || t === "boolean" || Array.isArray(p.enum);
    if (!primitive) throw new Error(`Élicitation : le champ « ${k} » doit être une primitive (string, number, boolean, enum).`);
  }
  return { type: "object", properties, ...(Array.isArray(full.required) && full.required.length > 0 && { required: full.required }) };
}
