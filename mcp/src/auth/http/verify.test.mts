import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SignJWT } from "jose";
import { OTHER_USER, TEST_USER } from "../../testing/context.js";
import { CLIENT_ID, ISSUER, makeKeys, PUBLIC_URL, signToken } from "../../transport/http/testkit.mjs";
import { bearerChallenge, metadataPath, metadataUrl, resourceMetadata } from "./metadata.js";
import { bearerToken, createHttpAuth, DB_PROOF_HEADER, defaultAccountClient } from "./resolver.js";
import { canonicalResource, createTokenVerifier, type TokenError, type TokenRejection } from "./verify.js";

const keys = await makeKeys();
const verify = createTokenVerifier({ issuer: ISSUER, resource: PUBLIC_URL, keys: keys.jwks });

async function rejected(token: string, reason: TokenRejection, v = verify) {
  await assert.rejects(v(token), (err: TokenError) => {
    assert.equal(err.name, "TokenError");
    assert.equal(err.reason, reason);
    return true;
  });
}

describe("vérification d'un jeton porteur (§ 7.2.3)", () => {
  it("jeton du serveur OAuth de Supabase restreint par le hook (role kairo_mcp + client_id) : accepté", async () => {
    const v = await verify(await signToken(keys));
    assert.equal(v.sub, TEST_USER);
    assert.equal(v.clientId, CLIENT_ID);
    assert.equal(v.audienceBound, false);
    assert.ok(v.exp > Date.now() / 1000);
  });

  it("aud = URL du serveur MCP (RFC 8707) : accepté même sans client_id, forme canonique comparée", async () => {
    const v = await verify(await signToken(keys, { aud: ["authenticated", "HTTPS://MCP.TEST/mcp/"], client_id: undefined }));
    assert.equal(v.audienceBound, true);
    assert.equal(v.clientId, undefined);
  });

  it("expiré : refusé ; expiré depuis moins de 30 s : toléré (dérive d'horloge)", async () => {
    const now = Math.floor(Date.now() / 1000);
    await rejected(await signToken(keys, {}, { iat: now - 3700, expiresIn: 3600 }), "expire");
    const v = await verify(await signToken(keys, {}, { iat: now - 3610, expiresIn: 3600 }));
    assert.equal(v.sub, TEST_USER);
  });

  it("mauvais émetteur : refusé", async () => {
    await rejected(await signToken(keys, { iss: "https://autre-projet.supabase.co/auth/v1" }), "emetteur");
  });

  it("sans client_id (jeton de session de l'app) : refusé — pas de token passthrough", async () => {
    await rejected(await signToken(keys, { client_id: undefined }), "client_oauth_absent");
  });

  it("aud qui nomme une autre ressource : refusé, même avec client_id", async () => {
    await rejected(await signToken(keys, { aud: "https://autre-serveur.example/mcp" }), "ressource");
  });

  it("mode strict : aud doit nommer ce serveur", async () => {
    const strict = createTokenVerifier({ issuer: ISSUER, resource: PUBLIC_URL, keys: keys.jwks, audience: "strict" });
    await rejected(await signToken(keys), "ressource", strict);
    assert.equal((await strict(await signToken(keys, { aud: PUBLIC_URL.href }))).audienceBound, true);
  });

  it("signé par une autre clé, ou en HS256 (secret partagé) : refusé", async () => {
    const other = await makeKeys(keys.kid);
    await rejected(await signToken(other), "signature");
    const hs = await new SignJWT({ sub: TEST_USER, role: "kairo_mcp", aud: "authenticated", client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "HS256", kid: keys.kid })
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("x".repeat(32)));
    await rejected(hs, "signature");
  });

  it("S3 : jeton OAuth resté `authenticated` (hook absent) ou session de l'app : refusé", async () => {
    await rejected(await signToken(keys, { role: "authenticated" }), "role_non_restreint");
    await rejected(await signToken(keys, { role: "authenticated", client_id: undefined }), "role_non_restreint");
    await rejected(await signToken(keys, { role: "authenticated", aud: PUBLIC_URL.href }), "role_non_restreint");
    await rejected(await signToken(keys, { role: undefined }), "compte");
  });

  it("rôle anon / service_role, compte anonyme, sub non UUID : refusé", async () => {
    await rejected(await signToken(keys, { role: "anon" }), "compte");
    await rejected(await signToken(keys, { role: "service_role" }), "compte");
    await rejected(await signToken(keys, { is_anonymous: true }), "compte");
    await rejected(await signToken(keys, { sub: "pas-un-uuid" }), "compte");
  });

  it("jeton illisible ou vide : refusé", async () => {
    await rejected("abc.def.ghi", "malforme");
    await rejected("", "absent");
  });

  it("forme canonique d'une ressource (RFC 8707 / spec MCP)", () => {
    assert.equal(canonicalResource("HTTPS://Mcp.Example.com/mcp/"), "https://mcp.example.com/mcp");
    assert.equal(canonicalResource("https://mcp.example.com"), "https://mcp.example.com");
    assert.equal(canonicalResource("https://mcp.example.com#frag"), null);
    assert.equal(canonicalResource("authenticated"), null);
  });
});

describe("métadonnées RFC 9728 et défi WWW-Authenticate", () => {
  it("chemin bien connu inséré avant le chemin de la ressource", () => {
    assert.equal(metadataPath(PUBLIC_URL), "/.well-known/oauth-protected-resource/mcp");
    assert.equal(metadataUrl(PUBLIC_URL), "https://mcp.test/.well-known/oauth-protected-resource/mcp");
    const doc = resourceMetadata({ resource: PUBLIC_URL, authorizationServers: [ISSUER] });
    assert.equal(doc.resource, "https://mcp.test/mcp");
    assert.deepEqual(doc.authorization_servers, [ISSUER]);
    assert.deepEqual(doc.bearer_methods_supported, ["header"]);
    assert.equal("scopes_supported" in doc, false);
  });

  it("401 sans jeton : resource_metadata seul ; jeton refusé : error=invalid_token ; valeurs ASCII", () => {
    assert.equal(
      bearerChallenge({ resource: PUBLIC_URL }),
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"',
    );
    const c = bearerChallenge({ resource: PUBLIC_URL, error: "invalid_token", description: 'expiré "x"', scopes: ["openid"] });
    assert.match(c, /scope="openid"/);
    assert.match(c, /error="invalid_token"/);
    assert.match(c, /error_description="expir x"/);
  });
});

describe("résolveur de compte HTTP", () => {
  it("en-tête Authorization : Bearer insensible à la casse, rien d'autre", () => {
    assert.equal(bearerToken({ authorization: "Bearer abc.def-ghi_jk" }), "abc.def-ghi_jk");
    assert.equal(bearerToken({ authorization: "bearer   xyz" }), "xyz");
    assert.equal(bearerToken({ authorization: "Basic dXNlcjpwYXNz" }), null);
    assert.equal(bearerToken({ authorization: ["Bearer a", "Bearer b"] }), null);
    assert.equal(bearerToken({}), null);
  });

  it("principal http-bearer + client du compte ; paywall demandé une fois par jeton", async () => {
    let calls = 0;
    const tokens: string[] = [];
    const auth = createHttpAuth({
      verify,
      supabaseUrl: "https://ref-test.supabase.co",
      supabaseAnonKey: "anon",
      createDb: (t) => {
        tokens.push(t);
        return {
          rpc: async (name: string) => {
            calls++;
            assert.equal(name, "kairo_has_access");
            return { data: false, error: null };
          },
        } as never;
      },
    });
    const token = await signToken(keys, { sub: OTHER_USER, scope: "openid email" });
    const ctx = await auth.resolver({ headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(ctx.principal, { userId: OTHER_USER, via: "http-bearer", clientId: CLIENT_ID, scopes: ["openid", "email"] });
    assert.deepEqual(tokens, [token]);
    const again = await auth.authenticate(token);
    assert.equal(await again.hasAccess(), false);
    assert.equal(await again.hasAccess(), false);
    assert.equal(calls, 1);
  });

  it("base muette au paywall : indisponible (jamais un accès ouvert par défaut)", async () => {
    const auth = createHttpAuth({
      verify,
      supabaseUrl: "x",
      supabaseAnonKey: "anon",
      createDb: () => ({ rpc: async () => ({ data: null, error: { code: "", message: "fetch failed" } }) }) as never,
    });
    const ctx = await auth.authenticate(await signToken(keys));
    await assert.rejects(ctx.hasAccess(), { code: "indisponible" });
  });

  it("S3 : le client du compte envoie la preuve du serveur à PostgREST (et pas sans elle)", async () => {
    const seen: Array<{ url: string; proof: string | null; auth: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input), proof: h.get(DB_PROOF_HEADER), auth: h.get("authorization") });
      return new Response("true", { status: 200, headers: { "content-type": "application/json" } });
    };
    const proof = "p".repeat(44);
    const token = await signToken(keys);
    const db = defaultAccountClient("https://ref-test.supabase.co", "anon", token, proof, fakeFetch);
    await db.rpc("kairo_has_access");
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/rest\/v1\/rpc\/kairo_has_access$/);
    assert.equal(seen[0].proof, proof);
    assert.equal(seen[0].auth, `Bearer ${token}`);
    await defaultAccountClient("https://ref-test.supabase.co", "anon", token, undefined, fakeFetch).rpc("kairo_has_access");
    assert.equal(seen[1].proof, null);
  });

  it("sans jeton : TokenError absent", async () => {
    const auth = createHttpAuth({ verify, supabaseUrl: "x", supabaseAnonKey: "anon" });
    await assert.rejects(auth.resolver({ headers: {} }), { reason: "absent" });
  });
});
