import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ClientView, clientSupportsFormElicitation } from "./protocol.js";

const view = (name: string | undefined, elicitation: unknown = {}): ClientView =>
  ({
    era: "legacy",
    protocolVersion: "2025-11-25",
    capabilities: { elicitation } as ClientView["capabilities"],
    info: name ? { name, version: "1" } : undefined,
  }) as ClientView;

describe("élicitation selon le client", () => {
  it("ChatGPT (formulaire qui ne répond pas) passe par l'argument confirme", () => {
    for (const name of ["openai-mcp", "OpenAI", "chatgpt-connector", "ChatGPT"]) {
      assert.equal(clientSupportsFormElicitation(view(name)), false, name);
    }
  });
  it("Claude et les autres gardent l'élicitation qu'ils annoncent", () => {
    assert.equal(clientSupportsFormElicitation(view("claude-ai")), true);
    assert.equal(clientSupportsFormElicitation(view("cursor-vscode", { form: {} })), true);
    assert.equal(clientSupportsFormElicitation(view(undefined)), true);
    assert.equal(clientSupportsFormElicitation(view("claude-ai", null)), false);
  });
});
