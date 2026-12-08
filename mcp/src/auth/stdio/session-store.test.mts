/**
 * Session stdio partagée entre processus (incident du 26/10 : Claude Code + Claude Desktop +
 * plusieurs sessions sur le même `~/.kairo/mcp-session.json` → réutilisation d'un refresh token
 * déjà tourné → Supabase révoque la famille). Le faux GoTrue ci-dessous est PLUS STRICT que le
 * vrai : aucune fenêtre de grâce, la moindre réutilisation révoque toute la famille.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openStdioSession } from "./session.js";
import { createSessionKeeper, readSession, SessionError, withSessionLock, writeSession } from "./session-store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "session-store.child.mts");
const USER = "11111111-1111-4111-8111-111111111111";

function jwt(sub: string, ttlSec: number, n: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + ttlSec, n })}.sig`;
}

/** Faux GoTrue : rotation stricte des refresh tokens, détection de réutilisation sans grâce. */
class FakeGoTrue {
  server!: Server;
  url = "";
  ttlSec = 3600;
  refreshCalls = 0;
  reuseDetected = 0;
  revoked = new Set<string>();
  private n = 0;
  private tokens = new Map<string, { family: string; used: boolean }>();
  lastAuth: string[] = [];

  issue(family = `fam-${++this.n}`, sub = USER): { accessToken: string; refreshToken: string } {
    const refreshToken = `rt-${family}-${++this.n}`;
    this.tokens.set(refreshToken, { family, used: false });
    return { accessToken: jwt(sub, this.ttlSec, this.n), refreshToken };
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (req.url?.startsWith("/auth/v1/token")) {
          this.refreshCalls++;
          const rt = (JSON.parse(body || "{}") as { refresh_token?: string }).refresh_token ?? "";
          const t = this.tokens.get(rt);
          if (!t) return send(400, { error_code: "refresh_token_not_found" });
          if (this.revoked.has(t.family)) return send(400, { error_code: "session_not_found" });
          if (t.used) {
            this.reuseDetected++;
            this.revoked.add(t.family);
            return send(400, { error_code: "refresh_token_already_used" });
          }
          t.used = true;
          const next = this.issue(t.family);
          return send(200, { access_token: next.accessToken, refresh_token: next.refreshToken, token_type: "bearer" });
        }
        this.lastAuth.push(String(req.headers.authorization ?? ""));
        if (req.url?.startsWith("/auth/v1/user")) return send(200, { id: USER });
        if (req.url?.startsWith("/rest/v1/")) {
          const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
          const exp = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString() || "{}") as { exp?: number }).exp ?? 0;
          if (exp * 1000 <= Date.now()) return send(401, { code: "PGRST303", message: "JWT expired" });
          return send(200, []);
        }
        return send(404, {});
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }
}

function tmpSessionFile(): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), "kairo-session-")), "mcp-session.json");
}

interface ChildOut {
  tokens: string[];
  refreshes: number;
  error?: string;
}

function runChild(args: (string | number)[]): Promise<ChildOut> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", CHILD, ...args.map(String)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => {
      out += c;
    });
    p.stderr.on("data", (c) => {
      err += c;
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`enfant ${code} : ${err}`));
      resolve(JSON.parse(out.trim()) as ChildOut);
    });
  });
}

describe("session stdio partagée : N processus réels sur le même fichier", { timeout: 120_000 }, () => {
  const gotrue = new FakeGoTrue();
  before(() => gotrue.start());
  after(() => gotrue.stop());

  it("contre-épreuve : le faux GoTrue révoque la famille à la première réutilisation (l'ancien comportement)", async () => {
    const s = gotrue.issue();
    const call = () =>
      fetch(`${gotrue.url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        body: JSON.stringify({ refresh_token: s.refreshToken }),
      });
    assert.equal((await call()).status, 200);
    const before = gotrue.reuseDetected;
    assert.equal((await call()).status, 400); // deux processus avec le même jeton en mémoire
    assert.equal(gotrue.reuseDetected, before + 1);
  });

  it("8 processus démarrent ensemble sur un jeton expiré : UN seul renouvellement, tous reprennent le même jeton", async () => {
    const file = tmpSessionFile();
    gotrue.ttlSec = -10; // le jeton du fichier est déjà expiré
    writeSession(file, gotrue.issue());
    gotrue.ttlSec = 3600;
    const calls0 = gotrue.refreshCalls;
    const reuse0 = gotrue.reuseDetected;
    const startAt = Date.now() + 2500; // laisse le temps aux 8 enfants de charger tsx
    const outs = await Promise.all(Array.from({ length: 8 }, () => runChild([file, gotrue.url, startAt, 0, 0, 120_000])));

    for (const o of outs) assert.equal(o.error, undefined, o.error);
    assert.equal(gotrue.refreshCalls - calls0, 1, "un seul appel de renouvellement pour les 8 processus");
    assert.equal(gotrue.reuseDetected - reuse0, 0, "aucune réutilisation détectée");
    assert.equal(
      outs.reduce((n, o) => n + o.refreshes, 0),
      1,
    );
    const tokens = new Set(outs.flatMap((o) => o.tokens));
    assert.equal(tokens.size, 1, "tous les processus utilisent le jeton renouvelé");
    assert.equal(readSession(file)?.accessToken, [...tokens][0]);
  });

  it("6 processus tournent 5 s avec des jetons de 2 s : renouvellements réguliers, famille jamais révoquée", async () => {
    const file = tmpSessionFile();
    gotrue.ttlSec = 2;
    const first = gotrue.issue();
    writeSession(file, first);
    const calls0 = gotrue.refreshCalls;
    const reuse0 = gotrue.reuseDetected;
    try {
      const startAt = Date.now() + 2500;
      // marge 1 s : chaque jeton sert ~1 s, puis il est renouvelé par UN des processus
      const outs = await Promise.all(Array.from({ length: 6 }, () => runChild([file, gotrue.url, startAt, 5000, 20, 1000])));
      for (const o of outs) assert.equal(o.error, undefined, o.error);
      const calls = gotrue.refreshCalls - calls0;
      assert.equal(gotrue.reuseDetected - reuse0, 0, "aucune réutilisation détectée");
      assert.equal(
        outs.reduce((n, o) => n + o.refreshes, 0),
        calls,
        "chaque appel vient d'un processus qui a écrit le fichier",
      );
      assert.ok(calls >= 3 && calls <= 8, `renouvellements : ${calls} (≈ un par seconde, pas un par processus)`);
      // la famille vit toujours : le refresh token du fichier se renouvelle encore
      const r = await fetch(`${gotrue.url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        body: JSON.stringify({ refresh_token: readSession(file)?.refreshToken }),
      });
      assert.equal(r.status, 200);
    } finally {
      gotrue.ttlSec = 3600;
    }
  });
});

describe("session stdio : verrou, écriture atomique, compte", () => {
  it("écriture atomique : fichier 0600, aucun fichier temporaire laissé", () => {
    const file = tmpSessionFile();
    writeSession(file, { accessToken: "a", refreshToken: "r" });
    writeSession(file, { accessToken: "b", refreshToken: "s" });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(path.dirname(file)), ["mcp-session.json"]);
    assert.deepEqual(readSession(file), { accessToken: "b", refreshToken: "s" });
  });

  it("verrou abandonné par un processus mort : repris ; verrou d'un processus vivant : attendu", async () => {
    const file = tmpSessionFile();
    // pid d'un processus terminé
    const dead = await new Promise<number>((resolve) => {
      const p = execFile(process.execPath, ["-e", "0"]);
      p.on("exit", () => resolve(p.pid ?? 999_999));
    });
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: dead, at: Date.now(), nonce: "x" }));
    assert.equal(await withSessionLock(file, () => "pris", { timeoutMs: 2000 }), "pris");
    assert.equal(existsSync(`${file}.lock`), false, "libéré après usage");

    // verrou vivant (ce processus) et récent : on attend jusqu'à l'échéance
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), nonce: "y" }));
    await assert.rejects(
      withSessionLock(file, () => "non", { timeoutMs: 200 }),
      /verrou/,
    );
    // bail dépassé : repris même si le processus vit
    assert.equal(await withSessionLock(file, () => "repris", { timeoutMs: 2000, leaseMs: 0 }), "repris");

    // le verrou d'un autre, posé pendant notre travail (nonce différent), n'est pas retiré à la sortie
    await withSessionLock(file, () => {
      writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), nonce: "autre" }));
    });
    assert.match(readFileSync(`${file}.lock`, "utf8"), /"autre"/);
  });

  it("le fichier réécrit pour un AUTRE compte : refusé, jamais adopté", async () => {
    const gotrue = new FakeGoTrue();
    await gotrue.start();
    try {
      const file = tmpSessionFile();
      gotrue.ttlSec = 1; // marge 2 min par défaut : à renouveler tout de suite
      writeSession(file, gotrue.issue());
      gotrue.ttlSec = 3600;
      const keeper = createSessionKeeper({ file, supabaseUrl: gotrue.url, anonKey: "anon" });
      writeSession(file, gotrue.issue(undefined, "22222222-2222-4222-8222-222222222222"));
      await assert.rejects(keeper.accessToken(), (e: unknown) => e instanceof SessionError && /autre compte/.test(e.message));
    } finally {
      await gotrue.stop();
    }
  });

  it("refresh token refusé : SessionError classée non_autorise (code PGRST301), message sans jeton", async () => {
    const gotrue = new FakeGoTrue();
    await gotrue.start();
    try {
      const file = tmpSessionFile();
      gotrue.ttlSec = -5;
      writeSession(file, { ...gotrue.issue(), refreshToken: "rt-inconnu" });
      const keeper = createSessionKeeper({ file, supabaseUrl: gotrue.url, anonKey: "anon" });
      await assert.rejects(keeper.accessToken(), (e: unknown) => {
        assert.ok(e instanceof SessionError);
        assert.equal(e.code, "PGRST301");
        assert.doesNotMatch(e.message, /rt-inconnu/);
        return true;
      });
    } finally {
      await gotrue.stop();
    }
  });

  it("session révoquée pendant que le serveur tourne : l'outil reçoit non_autorise (401 PGRST303), sans relances", async () => {
    const { fromDbError } = await import("../../core/errors.js");
    const gotrue = new FakeGoTrue();
    await gotrue.start();
    try {
      const file = tmpSessionFile();
      gotrue.ttlSec = 1;
      const s = gotrue.issue("fam-revoquee");
      gotrue.ttlSec = 3600;
      writeSession(file, s);
      const auth = await openStdioSession({ supabaseUrl: gotrue.url, supabaseAnonKey: "anon", sessionFile: file }, { marginMs: 0 });
      gotrue.revoked.add("fam-revoquee");
      await new Promise((r) => setTimeout(r, 1100)); // le jeton d'accès expire
      const t0 = Date.now();
      const { error } = await auth.db.from("my_opportunity").select("id");
      assert.ok(error);
      assert.equal(error.code, "PGRST303");
      assert.equal(fromDbError(error).code, "non_autorise");
      assert.ok(Date.now() - t0 < 1000, "pas de relances de postgrest-js");
    } finally {
      await gotrue.stop();
    }
  });

  it("openStdioSession : compte vérifié, chaque requête PostgREST porte le jeton du gardien (pas d'auto-refresh supabase-js)", async () => {
    const gotrue = new FakeGoTrue();
    await gotrue.start();
    try {
      const file = tmpSessionFile();
      const s = gotrue.issue();
      writeSession(file, s);
      const auth = await openStdioSession({ supabaseUrl: gotrue.url, supabaseAnonKey: "anon", sessionFile: file });
      assert.equal(auth.principal.userId, USER);
      const { error } = await auth.db.from("my_opportunity").select("id");
      assert.equal(error, null);
      assert.equal(gotrue.lastAuth.at(-1), `Bearer ${s.accessToken}`);
      assert.equal(gotrue.refreshCalls, 0, "jeton encore valide : aucun renouvellement");
    } finally {
      await gotrue.stop();
    }
  });
});

describe("point d'entrée stdio local (src/server.ts), processus réel", { timeout: 60_000 }, () => {
  it("deux serveurs démarrent sur la même session expirée : un seul renouvellement, initialize + tools/list servis", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const gotrue = new FakeGoTrue();
    await gotrue.start();
    const file = tmpSessionFile();
    gotrue.ttlSec = -10;
    writeSession(file, gotrue.issue());
    gotrue.ttlSec = 3600;
    const server = path.join(HERE, "..", "..", "server.ts");
    const open = async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", server],
        env: {
          PATH: process.env.PATH ?? "",
          KAIRO_SUPABASE_URL: gotrue.url,
          KAIRO_SUPABASE_ANON_KEY: "anon-test",
          KAIRO_MCP_SESSION_FILE: file,
          KAIRO_MCP_LOG_LEVEL: "error",
        },
        stderr: "ignore",
      });
      const client = new Client({ name: "claude-code-test", version: "0.0.0" });
      await client.connect(transport);
      return client;
    };
    try {
      const [a, b] = await Promise.all([open(), open()]);
      for (const c of [a, b]) {
        const { tools } = await c.listTools();
        assert.ok(tools.some((t) => t.name === "meilleures_offres"));
        await c.close();
      }
      assert.equal(gotrue.refreshCalls, 1, "un seul renouvellement pour les deux processus");
      assert.equal(gotrue.reuseDetected, 0);
    } finally {
      await gotrue.stop();
    }
  });
});
