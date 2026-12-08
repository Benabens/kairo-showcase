import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixedClock } from "../../core/clock.js";
import { KairoError } from "../../core/errors.js";
import { InputRequiredSignal } from "../../core/interaction.js";
import { testCtx } from "../../testing/context.js";
import { APP_IDS } from "../../testing/fixtures.js";
import { NO, writeDb, YES } from "../../testing/write-db.js";
import tool from "./changer-etape.js";

const TODAY = "2026-01-10";
const call = (w: ReturnType<typeof writeDb>, candidature_id: string, etape: string, answers: Record<string, unknown> = {}) =>
  tool.run(testCtx({ db: w.client, answers, clock: fixedClock(TODAY) }), { candidature_id, etape });
const row = (w: ReturnType<typeof writeDb>, id: string) => w.db.application.find((a) => a.id === id) as Record<string, unknown>;

describe("outil changer_etape", () => {
  it("demande la confirmation avant d'écrire", async () => {
    const w = writeDb(TODAY);
    await assert.rejects(call(w, APP_IDS.interview, "offre"), (e) => e instanceof InputRequiredSignal);
    assert.equal(row(w, APP_IDS.interview).status, "interview");
  });

  it("après le oui : UPDATE étroit (étape + dernier contact) + timeline « Passé en … », comme setStatus", async () => {
    const w = writeDb(TODAY);
    const before = { ...row(w, APP_IDS.interview) };
    const out = await call(w, APP_IDS.interview, "Offre", { confirmer: YES });
    assert.equal(out.statut, "deplacee");
    assert.equal(out.etape_precedente, "Entretien");
    const after = row(w, APP_IDS.interview);
    assert.equal(after.status, "offer");
    assert.equal(after.last_contact_at, TODAY);
    // Rien d'autre n'est touché : ni les notes, ni la prochaine action, ni la date de candidature.
    for (const k of ["notes", "next_action", "next_action_date", "applied_at"]) assert.deepEqual(after[k], before[k], k);
    assert.equal(w.db.activity.length, 1);
    assert.equal(w.db.activity[0].content, "Passé en Offre.");
  });

  it("passer en « Candidaté » pose la date de candidature si elle manquait", async () => {
    const w = writeDb(TODAY);
    row(w, APP_IDS.ignored).status = "saved";
    await call(w, APP_IDS.ignored, "applied", { confirmer: YES });
    assert.equal(row(w, APP_IDS.ignored).applied_at, TODAY);
  });

  it("accepte une date passée fournie par la personne", async () => {
    const w = writeDb(TODAY);
    row(w, APP_IDS.ignored).status = "saved";
    await tool.run(testCtx({ db: w.client, answers: { confirmer: YES }, clock: fixedClock(TODAY) }), {
      candidature_id: APP_IDS.ignored,
      etape: "applied",
      date: "2025-12-03",
    });
    assert.equal(row(w, APP_IDS.ignored).applied_at, "2025-12-03");
  });

  it("corrige la date d'une candidature déjà à cette étape", async () => {
    const w = writeDb(TODAY);
    await tool.run(testCtx({ db: w.client, answers: { confirmer: YES }, clock: fixedClock(TODAY) }), {
      candidature_id: APP_IDS.orphan,
      etape: "applied",
      date: "2025-11-19",
    });
    assert.equal(row(w, APP_IDS.orphan).applied_at, "2025-11-19");
  });

  it("même étape : rien à faire, aucune question", async () => {
    const w = writeDb(TODAY);
    const out = await call(w, APP_IDS.interview, "entretien");
    assert.equal(out.statut, "deja_a_cette_etape");
    assert.equal(w.db.activity.length, 0);
  });

  it("refus : rien n'est écrit", async () => {
    const w = writeDb(TODAY);
    const out = await call(w, APP_IDS.interview, "rejected", { confirmer: NO });
    assert.equal(out.statut, "refusee");
    assert.equal(row(w, APP_IDS.interview).status, "interview");
    assert.equal(w.db.activity.length, 0);
  });

  it("modifiée ailleurs entre la lecture et l'écriture : conflit, rien d'écrit", async () => {
    const w = writeDb(TODAY, {
      onAccessCheck: (db) => {
        const r = db.application.find((a) => a.id === APP_IDS.interview);
        if (r) r.updated_at = "2099-01-01T00:00:00Z";
      },
    });
    await assert.rejects(call(w, APP_IDS.interview, "offer", { confirmer: YES }), (e) => e instanceof KairoError && e.code === "conflit");
    assert.equal(row(w, APP_IDS.interview).status, "interview");
    assert.equal(w.db.activity.length, 0);
  });

  it("étape inconnue, candidature inconnue, paywall : erreurs typées, rien d'écrit", async () => {
    const w = writeDb(TODAY);
    await assert.rejects(call(w, APP_IDS.interview, "licorne"), (e) => e instanceof KairoError && e.code === "entree_invalide");
    await assert.rejects(
      call(w, "00000000-0000-4000-8000-000000000000", "offer"),
      (e) => e instanceof KairoError && e.code === "introuvable",
    );
    const p = writeDb(TODAY, { access: false });
    await assert.rejects(
      call(p, APP_IDS.interview, "offer", { confirmer: YES }),
      (e) => e instanceof KairoError && e.code === "acces_inactif",
    );
    assert.equal(row(p, APP_IDS.interview).status, "interview");
  });

  it("« ignoré » n'est pas une étape de changer_etape (c'est mettre_de_cote)", async () => {
    const w = writeDb(TODAY);
    await assert.rejects(call(w, APP_IDS.interview, "ignored"), (e) => e instanceof KairoError && e.code === "entree_invalide");
  });

  it("annotations : écrase l'étape (destructif), rejouable", () => {
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});
