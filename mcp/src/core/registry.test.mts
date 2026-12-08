import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { registryOf } from "../testing/context.js";
import { defineApp, defineTool, type ToolAnnotations } from "./capability.js";
import { defineExtension } from "./extension.js";
import { discoverRegistry, loadableFiles, RegistryError } from "./registry.js";

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function tool(name: string, over: Partial<Parameters<typeof defineTool>[0]> = {}) {
  return defineTool({
    name,
    title: "Titre",
    description: "Description.",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    annotations: READ,
    run: async () => ({ ok: true }),
    render: () => "ok",
    ...over,
  });
}

describe("registre : découverte par dossier", () => {
  it("trouve les 5 outils v1 dans src/capabilities/tools, en ordre déterministe", async () => {
    const r = await discoverRegistry();
    const names = r.tools.map((t) => t.name);
    // Phase 2 : les modules ajoutent leurs capacités (B : outils d'écriture + extension Tasks ;
    // C : ressources et prompts ; D : apps, vérifiées par capabilities/apps/apps.test.mts).
    for (const v1 of ["chercher", "echeances", "meilleures_offres", "offre", "suivi"]) assert.ok(names.includes(v1), v1);
    assert.deepEqual(names, [...names].sort());
  });

  it("ne charge que les fichiers de capacité (ni tests, ni aides `_x`, ni .d.ts, ni README)", () => {
    assert.deepEqual(loadableFiles(["b.ts", "a.js", "a.test.mts", "_aide.ts", "x.d.ts", "README.md", "c.mts"]), ["a.js", "b.ts", "c.mts"]);
  });

  it("refuse une capacité rangée dans le mauvais dossier, avec le chemin du fichier", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kairo-reg-"));
    mkdirSync(path.join(root, "capabilities", "tools"), { recursive: true });
    writeFileSync(path.join(root, "capabilities", "tools", "intrus.mjs"), 'export default { kind: "prompt", name: "x" };');
    await assert.rejects(
      discoverRegistry(root),
      (e: unknown) => e instanceof RegistryError && /capabilities\/tools\/intrus\.mjs/.test(e.message),
    );
  });

  it("refuse un fichier sans export default", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kairo-reg-"));
    mkdirSync(path.join(root, "capabilities", "prompts"), { recursive: true });
    writeFileSync(path.join(root, "capabilities", "prompts", "vide.mjs"), "export const x = 1;");
    await assert.rejects(discoverRegistry(root), /pas d'export default/);
  });

  it("un dossier absent vaut un dossier vide", async () => {
    const r = await discoverRegistry(mkdtempSync(path.join(tmpdir(), "kairo-reg-")));
    assert.equal(r.tools.length, 0);
  });
});

describe("registre : validation au démarrage", () => {
  it("refuse deux outils du même nom", () => {
    assert.throws(() => registryOf([tool("a"), tool("a")]), /déjà déclaré/);
  });

  it("refuse un nom hors snake_case", () => {
    assert.throws(() => registryOf([tool("Meilleures-Offres")]), /nom d'outil invalide/);
  });

  it("refuse un outil en lecture seule marqué destructif, ou sans ses quatre annotations", () => {
    assert.throws(() => registryOf([tool("a", { annotations: { ...READ, destructiveHint: true } })]), /lecture seule/);
    assert.throws(() => registryOf([tool("a", { annotations: { readOnlyHint: true } as ToolAnnotations })]), /quatre annotations/);
  });

  it("refuse un schéma d'entrée qui n'est pas un objet, ou non représentable en JSON Schema", () => {
    assert.throws(() => registryOf([tool("a", { input: z.string() as never })]), /z\.object/);
    assert.throws(() => registryOf([tool("a", { output: z.object({ d: z.date() }) as never })]));
  });

  it("une app se branche sur ses outils sans éditer leur fichier (_meta.ui.resourceUri fusionné)", () => {
    const app = defineApp({
      uri: "ui://kairo/offres",
      name: "offres",
      title: "Offres",
      description: "Vue",
      tools: ["a"],
      html: async () => "<html></html>",
    });
    const r = registryOf([tool("a", { meta: { autre: 1 } }), tool("b"), app]);
    assert.deepEqual(r.tool("a")?.meta, { autre: 1, ui: { resourceUri: "ui://kairo/offres" } });
    assert.equal(r.tool("b")?.meta, undefined);
    assert.throws(() => registryOf([tool("b"), app]), /outil lié inconnu/);
  });

  it("refuse deux extensions qui déclarent la même méthode", () => {
    const e1 = defineExtension({ id: "io.test/a", settings: {}, eras: ["modern"], methods: { "x/get": async () => ({}) } });
    const e2 = defineExtension({ id: "io.test/b", settings: {}, eras: ["modern"], methods: { "x/get": async () => ({}) } });
    assert.throws(() => registryOf([], [e1, e2]), /x\/get/);
  });
});
