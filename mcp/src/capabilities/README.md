# Capacités MCP — un fichier = une capacité

Chaque fichier `*.ts` de ces dossiers fait `export default defineX({...})` et est découvert au
démarrage par `core/registry.ts`. **Ajouter une capacité ne modifie aucun fichier partagé.**

| Dossier      | `define…`                                  | Propriétaire (phase 2)                    |
| ------------ | ------------------------------------------ | ----------------------------------------- |
| `tools/`     | `defineTool`                               | socle (5 outils v1) + module B (écriture) |
| `resources/` | `defineResource`, `defineResourceTemplate` | module C                                  |
| `prompts/`   | `definePrompt`                             | module C                                  |
| `apps/`      | `defineApp` (`ui://kairo/…`)               | module D                                  |

Règles (vérifiées au démarrage, le serveur refuse de démarrer sinon) :

- nom en snake_case français, unique ; URI de ressource `kairo://…`, d'app `ui://kairo/…` ;
- `input` / `output` / `args` / `variables` = `z.object(...)` convertible en JSON Schema 2020-12 ;
- outil : les quatre annotations explicites, `run(ctx, args)` + `render(out)` ; sortie validée
  contre `output` avant d'être envoyée ;
- une aide privée à un dossier se nomme `_aide.ts` (jamais chargée comme capacité) ;
  un schéma partagé par plusieurs dossiers va dans `src/kairo/schemas.ts` ;
- tests à côté : `nom.test.mts`, avec `testCtx()` (`src/testing/context.ts`).

Contrat complet : `mcp/ARCHITECTURE.md` § Registre.
