import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Ajv2020Module from "ajv/dist/2020.js";
import { z } from "zod";
import { discoverRegistry } from "./registry.js";
import { JSON_SCHEMA_2020_12, toElicitationSchema, toJsonSchema } from "./schema.js";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;

describe("schémas JSON 2020-12", () => {
  it("chaque outil publie des schémas d'entrée / de sortie valides au méta-schéma 2020-12, racine objet", async () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const t of (await discoverRegistry()).tools) {
      for (const [io, schema] of [
        ["input", toJsonSchema(t.input, "input")],
        ["output", toJsonSchema(t.output, "output")],
      ] as const) {
        assert.equal(schema.$schema, JSON_SCHEMA_2020_12, `${t.name} ${io}`);
        assert.equal(schema.type, "object", `${t.name} ${io}`);
        assert.ok(ajv.validateSchema(schema), `${t.name} ${io} : ${ajv.errorsText()}`);
        ajv.compile(schema);
      }
    }
  });

  it("la sortie réelle d'un outil passe son outputSchema publié (ajv, pas seulement Zod)", async () => {
    const ajv = new Ajv2020({ strict: false });
    const t = (await discoverRegistry()).tool("meilleures_offres");
    assert.ok(t);
    const validate = ajv.compile(toJsonSchema(t.output, "output"));
    assert.ok(validate({ offres: [], total_renvoye: 0 }));
    assert.ok(!validate({ offres: "pas un tableau", total_renvoye: 0 }));
  });

  it("un champ facultatif n'est pas requis en entrée", () => {
    const s = toJsonSchema(z.object({ a: z.string(), b: z.number().optional() }), "input");
    assert.deepEqual(s.required, ["a"]);
  });

  it("schéma d'élicitation : objet plat de primitives, sans $schema ; un champ imbriqué est refusé", () => {
    const s = toElicitationSchema(z.object({ ok: z.boolean(), choix: z.enum(["a", "b"]) }));
    assert.equal(s.$schema, undefined);
    assert.deepEqual(s.required, ["ok", "choix"]);
    assert.throws(() => toElicitationSchema(z.object({ x: z.object({ y: z.string() }) })), /primitive/);
  });
});
