# Extensions du protocole

Un fichier = une extension (`export default defineExtension({...})`, `core/extension.ts`),
découverte comme les capacités. Publiée dans `capabilities.extensions[id]` ; active seulement
quand le client déclare la même extension dans SES capacités.

- `tasks.ts` — `io.modelcontextprotocol/tasks` (module B) : `tasks/get|update|cancel`, et
  `interceptToolCall` qui rend `resultType: "task"` pour un outil `taskSupport` long.
- `io.modelcontextprotocol/ui` (MCP Apps) est publiée d'office dès qu'une app existe ; le module D
  peut la redéclarer ici (`ui.ts`) pour en préciser les réglages.

Contrat : `mcp/ARCHITECTURE.md` § Extensions.
