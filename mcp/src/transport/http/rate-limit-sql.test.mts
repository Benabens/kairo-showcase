/**
 * Migration 181 (`mcp_call`, `mcp_write`) contre Postgres LOCAL (scraper/tests/pg/embedded.sh,
 * jamais la prod). Ignoré sans KAIRO_TEST_DB_URL, comme les tests SQL du scraper.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DB_URL = process.env.KAIRO_TEST_DB_URL;
const sqlFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sql", "181_mcp_rate_limit.test.sql");

describe("migration 181 — cadence MCP en base", { skip: DB_URL ? false : "KAIRO_TEST_DB_URL non défini" }, () => {
  it("règles posées, compteur par compte, refus au-delà, ni lecture directe ni anon, idempotente", () => {
    const r = spawnSync("psql", [DB_URL as string, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", sqlFile], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /OK 181_mcp_rate_limit/);
  });
});
