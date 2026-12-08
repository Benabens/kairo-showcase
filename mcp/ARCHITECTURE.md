# Kairo MCP v2 — architecture

> **Notes de conception.** Écrites le 26/10/2026 (phase 1, socle). Spec cible : MCP **2026-07-28**
> (lue sur modelcontextprotocol.io le 26/10 : changelog, MRTR, versioning, `server/discover`, Tasks).
> Compatible **2025-11-25** pour les clients actuels (Claude Code, Claude Desktop, claude.ai).
> SDK : `@modelcontextprotocol/sdk` **1.32.1**, utilisé sans fork (§ 3).

Sommaire : 1 Principes · 2 Arborescence et propriétaires · 3 Ce que fait le SDK, ce que nous faisons ·
4 Flux d'une requête · 5 Contrats (registre, `Ctx`, moteur, transport, extensions) · 6 Compatibilité des ères ·
7 Authentification · 8 Élicitation (MRTR) · 9 Erreurs · 10 Quotas · 11 Observabilité · 12 Cache.

---

## 1. Principes

1. **Une capacité = un fichier.** Outil, ressource, prompt, app : chacun exporte une définition
   déclarative (`defineTool`, …) dans son dossier ; le registre les découvre. Un module de phase 2
   vit dans SON dossier et n'édite aucun fichier partagé.
2. **Le moteur ne dépend pas du transport ni de l'ère.** Il reçoit une `Envelope` (requête décodée +
   compte résolu) et rend un résultat. stdio, HTTP, 2025-11-25, 2026-07-28 : mêmes capacités, mêmes tests.
3. **Le compte de la personne, jamais service_role.** Chaque requête porte un client Supabase qui
   agit en son nom (clé anon + son jeton) : la RLS du compte et le paywall s'appliquent comme dans l'app.
4. **Rien n'est envoyé sans être validé.** Entrée validée par Zod ; `structuredContent` validé contre
   l'`outputSchema` publié ; une sortie hors schéma devient une erreur `sortie_invalide`, jamais un envoi.
5. **Échouer au démarrage plutôt que chez le client.** Nom en double, schéma non représentable en
   JSON Schema 2020-12, annotations incohérentes, app liée à un outil absent : le serveur refuse de démarrer.

## 2. Arborescence et propriétaires

```
mcp/
├── ARCHITECTURE.md                 ce fichier
├── biome.json · tsconfig*.json · package.json
└── src/
    ├── server.ts                   entrée stdio (inchangée pour Claude Code / Desktop)         socle
    ├── bootstrap.ts                createKairoEngine() : registre + moteur + défauts            socle
    ├── env.ts · login.ts           variables, connexion locale (lien magique / Google)          socle
    ├── core/                       le moteur et ses contrats                                     socle (phase 3 seulement)
    │   ├── capability.ts           defineTool / defineResource(Template) / definePrompt / defineApp
    │   ├── context.ts              Ctx
    │   ├── engine.ts               dispatch dual-era, MRTR, validation, mise en forme
    │   ├── extension.ts            defineExtension (Tasks, UI…)
    │   ├── registry.ts             découverte par dossier + validation
    │   ├── protocol.ts             versions, clés _meta, ère d'une requête
    │   ├── interaction.ts          ctx.input.elicit, InputRequiredSignal
    │   ├── request-state.ts        requestState scellé (AES-256-GCM)
    │   ├── errors.ts               KairoError, codes JSON-RPC, fromDbError
    │   ├── schema.ts               Zod → JSON Schema 2020-12
    │   ├── quota.ts · clock.ts
    ├── auth/
    │   ├── principal.ts            Principal, AuthContext, AuthResolver                          socle
    │   ├── stdio/                  session locale (npm run login)                                socle
    │   └── http/                   vérification JWT (JWKS), métadonnées RFC 9728                 module A
    ├── transport/
    │   ├── types.ts · sdk-bridge.ts · stdio.ts                                                   socle
    │   ├── http.ts                 interface serveHttp (stub)                                    module A (remplace)
    │   └── http/                   Streamable HTTP, en-têtes, CORS/Origin                        module A
    ├── capabilities/
    │   ├── tools/                  5 outils v1 (lecture)                                         socle
    │   │                           + outils d'écriture                                           module B
    │   ├── resources/              ressources et modèles                                          module C
    │   ├── prompts/                prompts                                                        module C
    │   └── apps/                   vues MCP Apps (ui://kairo/…)                                   module D
    ├── extensions/                 tasks.ts (module B), ui.ts facultatif (module D)
    ├── interaction/ · tasks/       aides internes du module B (si besoin)                        module B
    ├── apps/                       outillage de build des vues (bundler, gabarit)                module D
    ├── kairo/                      domaine : requêtes PostgREST, libellés, schémas partagés      partagé, voir § 2.1
    ├── observability/              logger (stderr JSON), traceur (W3C, OTel en phase 3)          socle
    └── testing/                    faux Supabase, fixtures, testCtx / testEngine                 partagé, voir § 2.1
deploy/ (dans mcp/)                 Dockerfile / railway.json                                     module A
```

### 2.1 Fichiers partagés : règle d'édition

- `src/kairo/queries.ts`, `columns.ts`, `schemas.ts`, `labels.ts` : **ajout seulement** (une
  fonction, une constante de plus, à la fin du fichier). Jamais de changement de signature d'une
  fonction existante en phase 2 : les conflits de fusion se limitent à deux ajouts en fin de fichier.
  Une requête propre à un module peut aussi vivre dans un fichier neuf (`src/kairo/ecritures.ts`
  pour B, `src/kairo/ressources.ts` pour C) — c'est le choix recommandé.
- `src/testing/fake-supabase.ts` : B en a besoin pour les écritures (`insert`, `update`, `rpc`).
  **B seul** l'étend (ajouts) ; C et D ne font que lire. `fixtures.ts` : ajout seulement.
- `package.json` : chaque module peut ajouter UNE dépendance justifiée dans sa PR ; la fusion de
  `package-lock.json` se règle par `npm install` en phase 3 (jamais de résolution à la main).
- Personne n'édite `src/core/**` en phase 2. Un manque dans le contrat se signale dans le rapport
  du module (« demande au socle ») et se traite en phase 3 ; d'ici là, contournement local au module.

## 3. Ce que fait le SDK 1.32.1, ce que nous faisons

Audit du 26/10 (fichiers `dist/esm/*.d.ts` du paquet installé) :

| Sujet | SDK 1.32.1 | Décision |
|---|---|---|
| Versions | `LATEST = 2025-11-25`, rien de 2026 (`server/discover`, `resultType`, MRTR, `ttlMs`, en-têtes `Mcp-Method`…) | `core/protocol.ts` + `core/engine.ts` servent 2026-07-28 eux-mêmes |
| `McpServer.registerTool` | Zod → JSON Schema **draft-7** (cible jamais passée), pas d'`icons`, pas de JSON Schema brut, `execution.taskSupport` forcé | **non utilisé** : le moteur publie `tools/list` en 2020-12 (`z.toJSONSchema`, Zod 4) |
| `Server` bas niveau | cadrage JSON-RPC, `initialize`, `ping`, annulation, `sendRequest`, `fallbackRequestHandler` | **utilisé** (`transport/sdk-bridge.ts`) : aucun handler standard enregistré, tout passe par `fallbackRequestHandler` → moteur |
| Tasks | design **expérimental 2025-11-25** (`tasks/result`, `tasks/list`, `ttl`, `InMemoryTaskStore`) | non utilisé ; extension 2026 `io.modelcontextprotocol/tasks` par `src/extensions/tasks.ts` (module B) |
| Élicitation | `elicitInput` (form / url) côté legacy | legacy : le moteur appelle `extra.sendRequest(elicitation/create)` ; moderne : MRTR maison |
| Streamable HTTP | `StreamableHTTPServerTransport` (Node) et `WebStandard…` ; sans état si `sessionIdGenerator` absent ; `req.auth` → `extra.authInfo` ; ne valide que `MCP-Protocol-Version` | module A : chemin legacy via le SDK, chemin moderne servi directement (§ 13 A) |
| Auth | `requireBearerAuth` (exige `expiresAt`), `mcpAuthMetadataRouter` (RFC 9728), `OAuthTokenVerifier` ; pas de CIMD côté serveur, pas d'`iss` RFC 9207 | module A : vérificateur JWT Supabase (jose, déjà dépendance du SDK) ; métadonnées RFC 9728 |
| MCP Apps | rien (`ui://`, `text/html;profile=mcp-app` absents) | `defineApp` + moteur (ressource + `_meta.ui.resourceUri` sur l'outil) ; module D |
| Résultats | schémas `looseObject` : champs en plus tolérés (`resultType`, `ttlMs`…) | on peut renvoyer les champs 2026 par le canal du SDK |

Quand le SDK 2.x (ou une 1.x tardive) livrera 2026-07-28, la couche `core/protocol.ts` +
`transport/sdk-bridge.ts` est le seul endroit à revoir ; les capacités ne bougent pas.

## 4. Flux d'une requête

```
stdio / HTTP ──► transport ──► Envelope {id, method, params, signal, legacy, auth, notify, ask?}
                                   │
                                   ▼
                     engine.handle(env)                                    core/engine.ts
   1. resolveClient(params, legacy) → ère + capacités client              core/protocol.ts
        _meta["io.modelcontextprotocol/protocolVersion"] présent → moderne (inconnue → -32022)
        sinon legacy (ce qu'a retenu initialize, ou 2025-11-25 sans capacité)
   2. span enfant du traceparent reçu en _meta ; logger marqué (trace_id, méthode, compte haché)
   3. dispatch(méthode)
        server/discover                     → versions, capacités, instructions (sans compte)
        tools/list|call                     → registre ; call : Zod(entrée) → quota → extensions
                                              (interceptToolCall) → interactive(run) → Zod(sortie) → render
        resources/list|templates/list|read  → ressources fixes, apps (ui://), modèles RFC 6570
        prompts/list|get, completion/complete
        méthode d'extension                 → ext.methods[méthode] si l'ère et le client le permettent
        autre                               → -32601
   4. shape(ère) : moderne = + resultType, _meta.serverInfo, ttlMs/cacheScope (listes, read, discover)
                   legacy  = champs 2026 retirés
   5. erreurs : outil → résultat isError ; reste → McpError (§ 9) ; span et journal fermés
```

`interactive()` (§ 8) enveloppe `tools/call`, `prompts/get`, `resources/read` : ce sont les trois
seules méthodes où la spec admet un `InputRequiredResult` (le moteur vérifie qu'aucune autre n'en rend).

## 5. Contrats

### 5.1 Registre (`core/registry.ts`, `core/capability.ts`)

Découverte : `discoverRegistry(srcRoot)` charge, triés par nom de fichier,
`capabilities/{tools,resources,prompts,apps}/*` et `extensions/*` (`.ts` sous tsx, `.js` dans `dist/`),
en ignorant `_*.ts`, `*.test.mts`, `*.d.ts`, `README.md`. Chaque fichier : `export default defineX({...})`.

```ts
defineTool({
  name: "meilleures_offres",            // ^[a-z][a-z0-9_]{0,63}$, unique
  title: "Meilleures offres",           // FR, affiché
  description: "…",                     // ce que le modèle lit pour choisir l'outil
  input: z.object({...}),               // Zod 4 → inputSchema 2020-12 (io: input)
  output: z.object({...}),              // → outputSchema 2020-12 ; structuredContent validé contre lui
  annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },  // les 4, obligatoires
  icons?, meta?,                        // meta = _meta publié (les apps y ajoutent ui.resourceUri)
  cost?: 1,                             // unités de quota
  taskSupport?: "forbidden" | "optional" | "required",   // extension Tasks (module B)
  async run(ctx, args) { … return sortie },              // jette KairoError ; pas d'effet avant le dernier elicit
  render(sortie) { return "texte lisible" },             // bloc content ; jamais un id brut
})
defineResource({ uri: "kairo://…", name, title, description, mimeType, cache?, annotations?, read(ctx) })
defineResourceTemplate({ uriTemplate: "kairo://offres/{id}", variables: z.object({id: …}), complete?, list?, read(ctx, vars, uri) })
definePrompt({ name, title, description, args: z.object({...chaînes}), complete?, get(ctx, args) })
defineApp({ uri: "ui://kairo/…", name, title, description, tools: ["…"], html(ctx), csp?, prefersBorder?, toolMeta? })
```

Ordre de publication : par nom / URI (la spec 2026-07-28 demande un `tools/list` déterministe,
pour le cache de prompt du client). Les vues se branchent sur leurs outils **sans éditer le fichier
de l'outil** : le registre fusionne `toolMeta(uri)` (défaut `{ ui: { resourceUri } }`) dans `meta`.

### 5.2 `Ctx` (`core/context.ts`) — tout ce qu'une capacité reçoit

| Champ | Rôle |
|---|---|
| `user: Principal` | `userId`, `via` (`stdio-session` / `http-bearer`), `clientId?`, `scopes` |
| `db: SupabaseClient` | client du compte (RLS). Jamais service_role. |
| `log: Logger` | JSON sur stderr, déjà marqué ; **jamais de contenu ni d'e-mail** |
| `trace`, `span` | sous-spans : `ctx.trace.startSpan("nom", attrs, ctx.span)` ; `span.traceparent()` à propager |
| `clock` | `now()`, `today()` — jamais `Date` en direct |
| `signal` | annulation du client |
| `request` | `id`, `method`, `client` (ère, version, capacités, info), `meta` brut |
| `input.elicit(key, {message, schema})` | élicitation, quelle que soit l'ère (§ 8) |
| `charge(action, cost)` | coût de quota en plus du coût de base |
| `progress(p, total?, msg?)` | `notifications/progress` si `progressToken`, sinon rien |

Une capacité n'importe ni le SDK, ni un transport, ni `process.env`. Test unitaire : `testCtx({ db, clock, answers })`.

### 5.3 Moteur (`core/engine.ts`)

```ts
createEngine({ registry, server: {name, version, title?, instructions?}, sealer, quota, log, tracer?, clock?, listCache? }): Engine
engine.capabilities()  // tools / resources / prompts / completions / extensions, selon le registre
engine.handle(env: Envelope): Promise<JsonObject>   // jette McpError pour une erreur de protocole
```

`createKairoEngine()` (`bootstrap.ts`) assemble les défauts : registre découvert, clé de
`requestState` aléatoire par processus, quota seau à jetons (120 / 2 par s), logger `KAIRO_MCP_LOG_LEVEL`.

### 5.4 Transport (`transport/`)

Un transport décode, résout le compte (`AuthResolver`), construit une `Envelope` et appelle
`engine.handle`. Il rend un `TransportBinding { kind, address, close() }`.

- `serveStdio(engine, auth)` — fait. Un processus = un compte. Sert legacy ET moderne sur le même canal.
- `connectEngine(transport, { engine, resolveAuth })` / `createSdkServer(...)` — pont SDK réutilisable
  (stdio, tests en mémoire, chemin legacy HTTP).
- `serveHttp(opts: HttpServeOptions)` — interface posée, implémentation module A.

### 5.5 Extensions (`core/extension.ts`)

```ts
defineExtension({
  id: "io.modelcontextprotocol/tasks", settings: {}, eras: ["modern"],
  methods: { "tasks/get": (ctx, params) => …, "tasks/update": …, "tasks/cancel": … },
  interceptToolCall: async ({ ctx, tool, args, execute }) => resultatDeRemplacement | undefined,
})
```

Publiée dans `capabilities.extensions[id]`. `interceptToolCall` n'est appelé que si le client a
déclaré la même extension (`_meta[…clientCapabilities].extensions`), après validation de l'entrée
et prélèvement du quota ; `execute(signal?)` lance l'appel normal validé (sans élicitation).
`io.modelcontextprotocol/ui` est publiée d'office dès qu'une app existe (réglages
`{ mimeTypes: ["text/html;profile=mcp-app"] }`), sauf si un fichier d'extension la déclare.

## 6. Compatibilité des ères (serveur « dual-era »)

| | Legacy (2025-11-25, Claude Code / Desktop / claude.ai aujourd'hui) | Moderne (2026-07-28) |
|---|---|---|
| Ouverture | `initialize` (SDK) ; capacités = `engine.capabilities()` | aucune ; `_meta` par requête ; `server/discover` facultatif |
| Version | négociée par le SDK (2025-11-25, 06-18, 03-26, 2024-11-05) | `io.modelcontextprotocol/protocolVersion` ; inconnue → **-32022** `{supported, requested}` |
| Capacités client | celles d'`initialize` | `io.modelcontextprotocol/clientCapabilities` à chaque requête |
| Résultats | sans `resultType`, `ttlMs`, `cacheScope` | `resultType` (`complete` / `input_required` / `task`), `_meta["io.modelcontextprotocol/serverInfo"]`, cache sur listes / read / discover |
| Élicitation | `elicitation/create` envoyé par le moteur (`env.ask`) | MRTR : `InputRequiredResult` + `requestState` scellé |
| Tasks | non servies | extension `io.modelcontextprotocol/tasks` (module B) |
| Ressource introuvable | -32002 | -32602 |
| Logging MCP | jamais émis (déprécié) ; stderr / OTel | jamais émis (interdit sans `logLevel` en `_meta`) |
| Sessions HTTP | `Mcp-Session-Id` (module A, en mémoire) | aucune |

Une version legacy annoncée dans `_meta` est refusée (-32022) : legacy = `initialize`, rien d'autre.
Une requête legacy sans `initialize` préalable est servie en 2025-11-25 sans capacité client.

## 7. Authentification

### 7.1 stdio (fait)
La session de `npm run login` (`~/.kairo/mcp-session.json`, 0600) → `openStdioSession(env)` →
`AuthContext { principal: { userId, via: "stdio-session" }, db }`. Inchangé en local (`node --env-file=mcp/.env mcp/dist/server.js`).
**Phase 3 (incident du 26/10)** : le fichier est partagé par plusieurs processus (Claude Code, Desktop…) ;
le renouvellement n'est plus confié à supabase-js mais au gardien `createSessionKeeper`
(`auth/stdio/session-store.ts`) : client en mode `accessToken`, relecture du fichier avant tout
renouvellement, verrou inter-processus O_EXCL + bail, écriture atomique, refresh à moins de 2 min de
l'expiration seulement, refresh token jamais gardé en mémoire.

### 7.2 HTTP (module A) — modèle cible
1. **Ressource protégée (RFC 9728).** `GET /.well-known/oauth-protected-resource/mcp` →
   `{ resource: "https://mcp.kairocareer.app/mcp", authorization_servers: ["https://<ref>.supabase.co/auth/v1"], scopes_supported, bearer_methods_supported: ["header"] }`.
   Toute requête sans jeton valide → `401` + `WWW-Authenticate: Bearer resource_metadata="…"`
   (sauf `server/discover`, servi anonyme).
2. **Serveur d'autorisation = Supabase Auth (serveur OAuth 2.1 de Supabase).** Les clients MCP
   font le flux code + PKCE + `resource` (RFC 8707) contre lui. Enregistrement : **CIMD préféré**
   (spec 2026-07-28 : DCR déprécié) si Supabase le sert, sinon DCR ; `iss` (RFC 9207) dans la
   réponse d'autorisation si Supabase le pose. À VÉRIFIER par A dans la doc Supabase du moment ;
   l'écran de consentement est une page de l'app (`app.kairocareer.app`) → PR app séparée, hors `mcp/`.
3. **Vérification du jeton** (`src/auth/http/verify.ts`) : JWT signé par les clés du projet
   (JWKS `https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`, `jose.createRemoteJWKSet`, cache),
   `iss` exact, `exp`/`nbf` (dérive ≤ 30 s), **liaison à la ressource** : `aud` contient l'URL MCP
   si Supabase la pose ; à défaut, le jeton doit venir du serveur OAuth (claim `client_id` présent)
   — un jeton de session de l'app (sans `client_id`) est refusé (pas de « token passthrough »,
   pas de confused deputy). Le jeton n'est jamais journalisé.
   **Phase 4 (S3, `docs/s3.md`)** : le hook « Custom Access Token » de la migration 187 pose
   `role = kairo_mcp` (aucun droit en base) sur tout jeton d'un client OAuth ; le serveur n'accepte
   QUE ce rôle (`role_non_restreint` sinon).
4. **Client au nom du compte** : `createClient(url, anonKey, { accessToken: async () => token })`
   + en-tête `x-kairo-mcp-proof` (`KAIRO_MCP_DB_PROOF`) : le pre-request PostgREST (187) ne fait
   passer un jeton `kairo_mcp` en `authenticated` qu'avec cette preuve → RLS de `sub`. Le même
   jeton, présenté directement à PostgREST / Storage / Realtime par le client, ne lit rien.
   **Jamais service_role** sur ce service.
5. **Paywall** : au premier usage d'un jeton, `rpc("kairo_has_access")` (cache jusqu'à `exp`) ;
   faux → `acces_inactif` sur tout sauf `server/discover` (sans ça, la politique RESTRICTIVE
   `paywall` rendrait des listes vides en silence — trompeur).
6. `AuthInfo` du SDK (chemin legacy) : renseigner `expiresAt` (sinon `requireBearerAuth` répond 401).

## 8. Élicitation (MRTR et legacy)

Côté capacité, une seule API : `await ctx.input.elicit("cle", { message, schema: z.object({...primitives}) })`
→ `{ action: "accept", content } | { action: "decline" } | { action: "cancel" }`.

- **Moderne** : réponse absente → `InputRequiredSignal` → le moteur rend
  `{ resultType: "input_required", inputRequests: { cle: { method: "elicitation/create", params: { mode: "form", message, requestedSchema } } }, requestState }`.
  Au retour (`inputResponses` + `requestState`), l'état est ouvert et vérifié, les réponses des
  seules clés en attente sont prises, la capacité est **ré-exécutée depuis le début**.
- **Legacy** : le moteur envoie `elicitation/create` au client (`env.ask`) et ré-exécute (8 tours max).
- **Client sans élicitation** (ni `elicitation.form`, ni `elicitation: {}`) : jamais de question
  envoyée (la spec l'interdit) → moderne : erreur JSON-RPC **-32021** `{ requiredCapabilities: { elicitation: { form: {} } } }`
  (HTTP 400, même sur `tools/call`) ; legacy : `client_incompatible` (`isError`). Phase 3, `docs/conformance.md`.
- `requestState` refusé (altéré, expiré, autre compte, autres arguments) → erreur JSON-RPC **-32602**, même
  sur `tools/call` (MRTR « MUST reject » ; jamais un `isError`).
- Réponse invalide ou manquante → la question est reposée (spec), pas d'erreur.

**`requestState`** (`core/request-state.ts`) : AES-256-GCM, contient `sub` (compte), `req`
(méthode + empreinte SHA-256 des paramètres saillants, JSON canonique), `exp` (10 min), les
réponses déjà données et les clés en attente. Refusé si altéré, expiré, présenté par un autre compte
ou sur d'autres arguments. Clé : aléatoire par processus en stdio ; **secret partagé entre instances
en HTTP** (`KAIRO_MCP_STATE_KEY`, 32 octets base64, module A). N'assure pas l'usage unique : un outil
d'écriture se protège côté base (clé d'idempotence = empreinte de la requête, module B).

**Règle dure** : une capacité ne produit **aucun effet de bord avant son dernier `elicit`**.

## 9. Erreurs

`KairoError(code, message, { retryAfterMs?, logDetail? })` — le `message` va au client (FR, lisible,
sans nom de table ni contenu) ; `logDetail` va au journal seulement.

| Code | Sens | `tools/call` | Ailleurs (JSON-RPC) |
|---|---|---|---|
| `entree_invalide` | argument refusé | `isError` | -32602 |
| `introuvable` | absent ou hors RLS (jamais distingués) | `isError` | -32602 (legacy, ressource : -32002) |
| `non_autorise` | session absente / expirée | `isError` | -32010 |
| `acces_inactif` | paywall | `isError` | -32011 |
| `quota_depasse` | cadence (+ `retryAfterMs`) | `isError` | -32012 |
| `conflit` | état concurrent | `isError` | -32013 |
| `client_incompatible` | client sans la capacité requise | `isError` | -32021 |
| `indisponible` | Supabase / réseau (réessayable) | `isError` | -32014 |
| `sortie_invalide` | sortie hors `outputSchema` (bug) | `isError` | -32603 |
| `interne` | tout le reste ; texte brut jamais renvoyé | `isError` | -32603 |

`tools/call` rend toujours un résultat `isError: true` (le modèle peut se corriger), avec
`_meta["app.kairocareer/error"] = { code, retryable, retryAfterMs? }`. Exceptions : outil inconnu
→ -32602, version inconnue → -32022, méthode inconnue → -32601. Erreur PostgREST →
`fromDbError()` (`PGRST301/303`, JWT → `non_autorise` ; `42501` → `non_autorise` ; reste → `indisponible`).
Plage des codes : `-32000…-32019` libre (Kairo y vit), `-32020…-32099` réservée à la spec.

## 10. Quotas

`Quota.take(userId, action, cost)` avant `tools/call` (`tool:<nom>`, `cost` de la définition),
`resources/read` (`resource`), `prompts/get` (`prompt:<nom>`). Listes, `server/discover`,
complétions : gratuits. Le retour MRTR (avec `requestState`) ne repaie pas.
- stdio : `tokenBucketQuota` en mémoire (garde-fou contre une boucle d'agent).
- HTTP (module A) : adaptateur `rate_limit_hit('mcp_call')` (`docs/ABUSE-LIMITS.md`), partagé entre
  instances. **Migration à écrire par A (règles `mcp_call`, `mcp_write`), testée en Postgres local,
  appliquée en prod séparément** ; en attendant, seau en mémoire (une instance Railway).
- Coût d'IA : aucun outil MCP n'appelle un LLM. Un outil qui enfile un job d'IA (`llm_job_enqueue`)
  passe par le quota du plan existant côté base, jamais par un appel direct.

## 11. Observabilité

- **Journal** : une ligne JSON par événement sur stderr (`observability/logger.ts`), niveau
  `KAIRO_MCP_LOG_LEVEL`. Champs : `trace_id`, `span_id`, `method`, `era`, `tool`, `user` (SHA-256
  tronqué), `duration_ms`, `code`. Interdits : arguments, contenus, réponses d'élicitation, e-mails, jetons.
  stdout est réservé au protocole en stdio.
- **Traces** : contexte W3C lu dans `_meta` (`traceparent`, `tracestate`, `baggage`, SEP-414) ;
  un span par requête, nommé par la méthode, attributs `mcp.method.name`, `mcp.protocol.version`,
  `jsonrpc.request.id`, `gen_ai.tool.name`, `mcp.client.name`, `error.code`. Phase 1 : `logTracer`
  (span → ligne de journal debug). Phase 3 : adaptateur `@opentelemetry/api` + export OTLP (Sentry
  accepte l'OTLP, `docs/OBSERVABILITY.md`) derrière la même interface `Tracer`.
- `notifications/message` (Logging MCP) : jamais émis (déprécié 2026-07-28).

## 12. Cache (`ttlMs` / `cacheScope`, SEP-2549)

Moderne seulement. Listes (`tools/list`, `prompts/list`, `resources/list`, `resources/templates/list`) :
`{ ttlMs: 300 000, cacheScope: "private" }` (la liste peut dépendre du compte : fonctions du
propriétaire). `server/discover` : 1 h, `public`. `resources/read` : `cache` de la définition
(défaut `0`, `private`). Une donnée de compte n'est **jamais** `public`.
