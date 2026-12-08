import { test } from "node:test";
import assert from "node:assert/strict";
import { planLink } from "../interviews/link.ts";
import { deriveApplication, planStep, type StepContext } from "../step-plan.ts";
import { NO_APPLY } from "../types.ts";
import type { Application, ApplicationEvent, ApplicationStatus } from "../types.ts";

const event = (step: string, occurredAt: string): ApplicationEvent => ({
  id: `e-${step}-${occurredAt}`,
  applicationId: "app-1",
  step,
  occurredAt,
  dueAt: null,
  note: null,
  link: null,
  source: "manual",
  createdAt: occurredAt,
});

const app = (status: ApplicationStatus, extra: Partial<Application> = {}): Application => ({
  id: "app-1", opportunityId: "o-1", status, appliedAt: "2026-10-01", lastContactAt: "2026-10-01", nextAction: "Relancer le 11 oct.",
  nextActionDate: "2026-10-11", notes: "mes notes", ...NO_APPLY, updatedAt: "2026-10-01T12:00:00.000Z", ...extra,
});

const ctx = (a: Application, events: ApplicationEvent[], now: string, echeances = true): StepContext => ({
  app: a, events, company: "Infosys", venue: "local", now, echeances,
});

const technical = { kind: "technical" as const, heldOn: "2026-10-27", title: "Entretien technique Python" };
const sent = [event("sent", "2026-10-01T12:00:00.000Z")];

test("rattaché le lendemain : étape datée du jour de l'entretien, carte en Entretien, relance à 10 jours, pas d'échéance (passé)", () => {
  const plan = planLink(ctx(app("applied"), sent, "2026-10-28T09:00:00.000Z"), technical, "ev-1");
  assert.ok(plan);
  assert.deepEqual(plan.event, {
    id: "ev-1", applicationId: "app-1", step: "tech_interview", occurredAt: "2026-10-27T12:00:00.000Z", dueAt: null,
    note: "Entretien technique Python", link: null, source: "manual", createdAt: "2026-10-28T09:00:00.000Z",
  });
  assert.equal(plan.application.status, "interview");
  assert.equal(plan.application.currentStep, "tech_interview");
  assert.equal(plan.application.nextAction, "Attendre la suite, relancer le 6 nov.");
  assert.equal(plan.application.nextActionDate, "2026-11-06");
  assert.equal(plan.application.nextDueAt, "2026-11-06T00:00:00.000Z");
  // Ce que la personne a écrit et les dates de contact ne bougent pas ; l'identité de la ligne non plus.
  assert.equal(plan.application.notes, "mes notes");
  assert.equal(plan.application.appliedAt, "2026-10-01");
  assert.equal(plan.application.lastContactAt, "2026-10-01");
  assert.equal(plan.application.updatedAt, "2026-10-01T12:00:00.000Z");
  assert.equal(plan.echeance, null);
});

test("rattaché le jour même : la prochaine action est l'entretien, et son échéance s'écrit (clé event:<étape>)", () => {
  const plan = planLink(ctx(app("applied"), sent, "2026-10-27T10:00:00.000Z"), technical, "ev-1");
  assert.ok(plan);
  assert.equal(plan.application.nextAction, "Entretien technique le 27 oct. — Entretien technique Python");
  assert.equal(plan.application.nextActionDate, "2026-10-27");
  assert.equal(plan.echeance?.kind, "interview");
  assert.equal(plan.echeance?.dueDay, "2026-10-27");
  assert.equal(plan.echeance?.company, "Infosys");
  assert.equal(plan.echeance?.applicationId, "app-1");
  assert.equal(plan.echeance?.sourceKey, "event:ev-1");
  // Sans la 160, aucune échéance : l'agenda lit l'étape elle-même.
  assert.equal(planLink(ctx(app("applied"), sent, "2026-10-27T10:00:00.000Z", false), technical, "ev-1")?.echeance, null);
});

test("une candidature refusée garde sa colonne et son étape ; l'entretien entre dans l'historique", () => {
  const events = [...sent, event("rejected", "2026-10-20T12:00:00.000Z")];
  const plan = planLink(ctx(app("rejected"), events, "2026-10-28T09:00:00.000Z"), technical, "ev-1");
  assert.ok(plan);
  assert.equal(plan.effect.moveCard, false);
  assert.equal(plan.event.step, "tech_interview");
  assert.equal(plan.application.status, "rejected");
  assert.equal(plan.application.currentStep, "rejected");
});

test("même étape déjà notée ce jour-là : rien à écrire dans la candidature", () => {
  const events = [...sent, event("tech_interview", "2026-10-27T08:00:00.000Z")];
  assert.equal(planLink(ctx(app("interview"), events, "2026-10-28T09:00:00.000Z"), technical, "ev-1"), null);
});

test("planStep = deriveApplication sur la timeline avec l'étape ajoutée (une seule règle, celle de store.syncDerived)", () => {
  const c = ctx(app("applied"), sent, "2026-10-28T09:00:00.000Z");
  const plan = planStep(c, "replied", { occurredAt: "2026-10-28T08:00:00.000Z", note: "  ok  " }, "ev-2");
  assert.equal(plan.event.note, "ok");
  assert.deepEqual(plan.application, deriveApplication(c.app, [plan.event, ...sent], "replied", "2026-10-28", "local"));
  // Une réponse reçue est un contact : `last_contact_at` = aujourd'hui (UTC, comme le store).
  assert.equal(plan.application.lastContactAt, "2026-10-28");
  assert.equal(plan.application.status, "replied");
});

test("deriveApplication : première candidature datée, étape forcée respectée", () => {
  const fresh = app("saved", { appliedAt: null, lastContactAt: null });
  const derived = deriveApplication(fresh, [event("sent", "2026-10-27T12:00:00.000Z")], undefined, "2026-10-27", "local");
  assert.equal(derived.status, "applied");
  assert.equal(derived.appliedAt, "2026-10-27");
  assert.equal(derived.lastContactAt, "2026-10-27");
  assert.equal(deriveApplication(fresh, [], "ghosted", "2026-10-27", "local").status, "ghosted");
});
