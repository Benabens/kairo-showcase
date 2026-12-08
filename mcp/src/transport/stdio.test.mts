import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { META } from "../core/protocol.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "..", "testing", "stdio-fixture.ts");
const tsxArgs = ["--import", "tsx", fixture];

describe("transport stdio, processus réel", () => {
  it("client legacy (initialize, comme Claude Code / Desktop) : liste et appelle les outils", async () => {
    const client = new Client({ name: "legacy", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: tsxArgs, stderr: "ignore" }));
    try {
      const { tools } = await client.listTools();
      // Les 5 outils v1 (lecture) ; les modules de phase 2 en ajoutent (B : écriture).
      for (const name of ["chercher", "echeances", "meilleures_offres", "offre", "suivi"]) {
        assert.ok(
          tools.some((t) => t.name === name),
          name,
        );
      }
      const r = (await client.callTool({ name: "meilleures_offres", arguments: { limite: 1 } })) as CallToolResult;
      assert.notEqual(r.isError, true);
    } finally {
      await client.close();
    }
  });

  it("client moderne (2026-07-28) sur le même binaire : sonde server/discover puis tools/call sans initialize", async () => {
    const child = spawn(process.execPath, tsxArgs, { stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });
    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (v: Record<string, unknown>) => void>();
    lines.on("line", (l) => {
      const msg = JSON.parse(l) as { id: number };
      const w = waiters.get(msg.id);
      if (w) w(msg);
      else responses.set(msg.id, msg);
    });
    const send = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const meta = {
      [META.protocolVersion]: "2026-07-28",
      [META.clientCapabilities]: {},
      [META.clientInfo]: { name: "moderne", version: "0" },
    };
    try {
      const discover = (await send(1, "server/discover", { _meta: meta })).result as Record<string, unknown>;
      assert.equal(discover.resultType, "complete");
      assert.ok((discover.supportedVersions as string[]).includes("2026-07-28"));
      const call = (await send(2, "tools/call", { name: "suivi", arguments: {}, _meta: meta })).result as Record<string, unknown>;
      assert.equal(call.resultType, "complete");
      assert.ok(call.structuredContent);
      const bad = await send(3, "tools/list", { _meta: { ...meta, [META.protocolVersion]: "2099-01-01" } });
      assert.equal((bad.error as { code: number }).code, -32022);
    } finally {
      child.kill();
    }
  });
});
