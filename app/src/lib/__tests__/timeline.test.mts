/** Suivi natif des candidatures — logique pure : étape → kanban, héritage des cartes
 * existantes, étape courante, prochaine action et urgence. `npm test`. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const T = await import("../timeline");
const { KANBAN_COLUMNS, KANBAN_ARCHIVED_STATUSES } = await import("../constants");
const { NO_APPLY } = await import("../types");

const app = (over: Partial<import("../types").Application> = {}): import("../types").Application => ({
  id: "app-1", opportunityId: "opp-1", status: "saved", appliedAt: null, lastContactAt: null,
  nextAction: null, nextActionDate: null, notes: null, ...NO_APPLY, ...over,
});
const ev = (step: string, occurredAt: string, over: Partial<import("../types").ApplicationEvent> = {}): import("../types").ApplicationEvent => ({
  id: `${step}-${occurredAt}`, applicationId: "app-1", step, occurredAt, dueAt: null, note: null, link: null, source: "manual", createdAt: occurredAt, ...over,
});
const TODAY = "2026-09-28";

describe("mapping étape → colonne du kanban", () => {
  it("couvre toutes les étapes et ne vise que des statuts existants", () => {
    const known = new Set([...KANBAN_COLUMNS.flatMap((c) => c.statuses), ...KANBAN_ARCHIVED_STATUSES]);
    for (const step of Object.keys(T.STEP_LABELS) as T.Step[]) {
      assert.ok(known.has(T.KANBAN_OF_STEP[step]), `${step} → ${T.KANBAN_OF_STEP[step]}`);
    }
    assert.equal(T.KANBAN_OF_STEP.prep_needs_human, "saved");
    assert.equal(T.KANBAN_OF_STEP.oa, "interview");
    assert.equal(T.KANBAN_OF_STEP.final_round, "interview");
    assert.equal(T.KANBAN_OF_STEP.sent, "applied");
  });
});

describe("migration des cartes existantes (miroir du backfill 022)", () => {
  it("chaque statut hérité donne une étape qui redonne le même statut", () => {
    for (const status of ["saved", "applied", "followed_up", "replied", "interview", "offer", "rejected", "ghosted", "ignored"] as const) {
      const step = T.legacyStepFor(app({ status }));
      assert.equal(T.KANBAN_OF_STEP[step], status, `${status} → ${step}`);
    }
    assert.equal(T.legacyStepFor(app({ status: "saved", applyStatus: "drafted" })), "prep_drafted");
    assert.equal(T.legacyStepFor(app({ status: "saved", applyStatus: "needs_human" })), "prep_needs_human");
  });
});

describe("étape courante : la colonne d'une issue posée à la main fait foi (28/10)", () => {
  it("carte glissée en Refusé, Sans nouvelles ou Offre après sa dernière étape : l'issue, sans relance", () => {
    const sent = [ev("sent", "2026-09-10T10:00:00.000Z")];
    assert.equal(T.currentStepOf(app({ status: "rejected", appliedAt: "2026-09-10" }), sent), "rejected");
    assert.equal(T.currentStepOf(app({ status: "ghosted" }), sent), "ghosted");
    assert.equal(T.currentStepOf(app({ status: "offer" }), [ev("tech_interview", "2026-09-20T10:00:00.000Z")]), "offer");
    assert.equal(T.nextActionFor(app({ status: "rejected", appliedAt: "2026-09-10" }), sent, TODAY), null);
    // L'étape de l'issue elle-même, ou une colonne qui n'est pas une issue : la dernière étape, comme avant.
    assert.equal(T.currentStepOf(app({ status: "rejected" }), [...sent, ev("rejected", "2026-09-20T10:00:00.000Z")]), "rejected");
    assert.equal(T.currentStepOf(app({ status: "interview" }), [...sent, ev("oa", "2026-09-20T10:00:00.000Z")]), "oa");
    assert.equal(T.currentStepOf(app({ status: "saved" }), sent), "sent");
  });
});

describe("étape courante et prochaine action", () => {
  it("wishlist sans dossier : rien à faire ; dossier brouillon : N champs à régler (dossier)", () => {
    assert.equal(T.nextActionFor(app(), [], TODAY), null);
    const dossier = { version: 1, job: { provider: "greenhouse", board: "x", ghId: "1", title: null, company: null, location: null, url: null, employmentType: null, duration: null, applyUrls: [] }, eligibility: { verdict: null, reasons: [], forced: false }, fields: [
      { key: "a", label: "A", fieldName: "a", type: "input_text", required: true, kind: "unknown" as const, value: "", source: "", confidence: "low" as const, flag: "a_remplir" as const },
      { key: "b", label: "B", fieldName: "b", type: "input_text", required: true, kind: "unknown" as const, value: "", source: "", confidence: "low" as const, flag: "a_remplir" as const },
      { key: "c", label: "C", fieldName: "c", type: "input_text", required: false, kind: "known" as const, value: "x", source: "", confidence: "high" as const, flag: null },
    ], empty: ["a", "b"], profileMissing: [], generatedAt: "", hash: "h" };
    const a = app({ applyStatus: "drafted", dossier });
    assert.equal(T.currentStepOf(a, []), "prep_drafted");
    const next = T.nextActionFor(a, [], TODAY);
    assert.equal(next?.label, "2 champs à régler");
    assert.equal(next?.resume, "dossier");
    assert.equal(next?.urgency, "today");
  });

  it("needs_human : court, jamais le message brut de l'exécuteur, urgent", () => {
    const next = T.nextActionFor(app({ applyStatus: "needs_human", applyError: "Locator.click: Timeout 30000ms exceeded." }), [], TODAY);
    assert.equal(next?.label, "Finir l'envoi toi-même");
    assert.doesNotMatch(next?.label ?? "", /Locator|Timeout/);
    assert.equal(next?.resume, "dossier");
    assert.equal(next?.urgency, "today");
  });

  it("envoyée : relance J+10, en retard si la date est passée", () => {
    const sent = app({ status: "applied", appliedAt: "2026-09-10" });
    const next = T.nextActionFor(sent, [ev("sent", "2026-09-10T10:00:00.000Z")], TODAY);
    assert.equal(next?.dueAt, "2026-09-20");
    assert.equal(next?.urgency, "overdue");
    assert.match(next?.label ?? "", /Relancer le 20 sept/);
    const recent = T.nextActionFor(sent, [ev("sent", "2026-09-22T10:00:00.000Z")], TODAY);  // J+10 = 2 oct.
    assert.equal(recent?.urgency, "week");
  });

  it("OA avec échéance : lien à ouvrir ; entretien futur : daté ; entretien passé : attendre", () => {
    const oa = T.nextActionFor(app({ status: "interview" }), [ev("sent", "2026-09-20T10:00:00.000Z"), ev("oa", "2026-09-27T10:00:00.000Z", { dueAt: "2026-10-04T00:00:00.000Z", link: "https://hackerrank.example" })], TODAY);
    assert.equal(oa?.label, "Test en ligne à passer avant le 4 oct.");
    assert.equal(oa?.resume, "link");
    assert.equal(oa?.link, "https://hackerrank.example");
    assert.equal(oa?.urgency, "week");
    const itv = T.nextActionFor(app({ status: "interview" }), [ev("tech_interview", "2026-10-02T09:00:00.000Z", { note: "systems" })], TODAY);
    assert.match(itv?.label ?? "", /Entretien technique le 2 oct/);
    const past = T.nextActionFor(app({ status: "interview" }), [ev("tech_interview", "2026-09-15T09:00:00.000Z")], TODAY);
    assert.match(past?.label ?? "", /relancer le 25 sept/);
    assert.equal(past?.urgency, "overdue");
  });

  it("refus / sans nouvelles / ignorée : plus rien à faire ; entretiens numérotés", () => {
    for (const step of ["rejected", "ghosted", "ignored"]) {
      assert.equal(T.nextActionFor(app({ status: "applied" }), [ev(step, "2026-09-27T10:00:00.000Z")], TODAY), null, step);
    }
    const events = [ev("tech_interview", "2026-09-01T10:00:00.000Z"), ev("tech_interview", "2026-09-10T10:00:00.000Z")];
    assert.equal(T.stepLabelFor(events, events[1]), "Entretien technique 2");
    assert.equal(T.urgencyOf("2026-09-28", TODAY), "today");
    assert.equal(T.urgencyOf("2026-10-10", TODAY), "later");
    assert.equal(T.urgencyOf(null, TODAY), "none");
  });
});
