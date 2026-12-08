import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { previousRun } from "./cron.js";
import { CRON_GRACE_MS, type RailwayService, railwayProblems } from "./steps/services.js";

const at = (iso: string) => new Date(iso);

describe("horaires cron", () => {
  it("le dernier créneau d'un cron quotidien, hebdomadaire, horaire", () => {
    assert.equal(previousRun("40 2 * * *", at("2026-12-05T10:00:00Z"))?.toISOString(), "2026-12-05T02:40:00.000Z");
    assert.equal(previousRun("40 2 * * *", at("2026-12-05T02:39:00Z"))?.toISOString(), "2026-12-04T02:40:00.000Z");
    // 05/12/2026 est un samedi : le lundi précédent est le 30/11.
    assert.equal(previousRun("23 5 * * 1", at("2026-12-05T10:00:00Z"))?.toISOString(), "2026-11-30T05:23:00.000Z");
    assert.equal(previousRun("17 * * * *", at("2026-12-05T10:16:00Z"))?.toISOString(), "2026-12-05T09:17:00.000Z");
    assert.equal(previousRun("0 6,18 * * *", at("2026-12-05T17:00:00Z"))?.toISOString(), "2026-12-05T06:00:00.000Z");
  });

  it("refuse un horaire illisible", () => {
    assert.throws(() => previousRun("61 * * * *", new Date()));
    assert.throws(() => previousRun("* * *", new Date()));
  });
});

describe("état Railway", () => {
  const now = at("2026-12-05T12:00:00Z");
  const cron = (name: string, schedule: string | null, last: string | null): RailwayService => ({
    name,
    cronSchedule: schedule,
    latestStatus: "SUCCESS",
    lastRunAt: last ? at(last) : null,
  });

  it("un cron à l'heure, rien à dire", () => {
    assert.deepEqual(railwayProblems([cron("kairo-backup", "40 2 * * *", "2026-12-05T02:40:05Z")], ["kairo-backup"], now), []);
  });

  it("un cron sans horaire (models-watch du 09/11) est signalé", () => {
    const p = railwayProblems([cron("kairo-models-watch", null, "2026-11-09T05:23:00Z")], ["kairo-models-watch"], now);
    assert.equal(p.length, 1);
    assert.match(p[0] ?? "", /n'a plus d'horaire/);
  });

  it("un cron qui a sauté son créneau est signalé, pas avant la marge", () => {
    const late = railwayProblems([cron("kairo-scan", "0 6 * * *", "2026-12-04T06:00:10Z")], [], now);
    assert.match(late[0] ?? "", /kairo-scan n'a pas tourné au créneau du 2026-12-05 06:00/);
    const early = new Date(at("2026-12-05T06:00:00Z").getTime() + CRON_GRACE_MS - 60_000);
    assert.deepEqual(railwayProblems([cron("kairo-scan", "0 6 * * *", "2026-12-04T06:00:10Z")], [], early), []);
  });

  it("un service continu planté est signalé ; un cron planté non (le webhook l'a dit)", () => {
    const worker: RailwayService = { name: "kairo-mcp", cronSchedule: null, latestStatus: "CRASHED", lastRunAt: null };
    const crashedCron: RailwayService = { ...cron("kairo-digest", "45 7 * * *", "2026-12-05T07:45:00Z"), latestStatus: "CRASHED" };
    assert.deepEqual(railwayProblems([worker, crashedCron], [], now), ["kairo-mcp : dernier déploiement planté"]);
  });

  it("un cron attendu absent du projet est signalé", () => {
    assert.deepEqual(railwayProblems([], ["kairo-season"], now), ["kairo-season absent du projet Railway"]);
  });
});
