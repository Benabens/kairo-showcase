/**
 * Migration 187 (S3 : jeton OAuth MCP restreint, pre-request PostgREST) contre Postgres LOCAL
 * (scraper/tests/pg/embedded.sh, jamais la prod). Ignoré sans KAIRO_TEST_DB_URL, comme 181.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const DB_URL = process.env.KAIRO_TEST_DB_URL;
const sqlFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "sql", "187_mcp_token_role.test.sql");

describe("migration 187 — jeton OAuth MCP inutilisable hors du serveur", { skip: DB_URL ? false : "KAIRO_TEST_DB_URL non défini" }, () => {
  it("hook, rôle sans droit, pre-request : refus sans preuve, RLS du compte avec, app inchangée", () => {
    const r = spawnSync("psql", [DB_URL as string, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", sqlFile], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /OK 187_mcp_token_role/);
  });
});
