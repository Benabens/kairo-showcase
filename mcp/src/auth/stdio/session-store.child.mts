/**
 * Processus enfant du test de concurrence (`session-store.test.mts`) : un « serveur stdio » réduit
 * à son gardien de session. Attend l'instant de départ commun, demande un jeton d'accès toutes
 * les `intervalMs` pendant `durationMs`, puis écrit sur stdout une ligne JSON :
 * { tokens: [jetons distincts obtenus], refreshes, error? }.
 *
 * Usage : node --import tsx session-store.child.mts <fichier> <url> <départ ms> <durée ms> <intervalle ms> <marge ms>
 */
import { setTimeout as sleep } from "node:timers/promises";
import { createSessionKeeper } from "./session-store.js";

const [file, url, startAt, durationMs, intervalMs, marginMs] = process.argv.slice(2);
const keeper = createSessionKeeper({
  file: String(file),
  supabaseUrl: String(url),
  anonKey: "anon-test",
  marginMs: Number(marginMs),
  lock: { timeoutMs: 20_000 },
});

await sleep(Math.max(0, Number(startAt) - Date.now()));
const end = Date.now() + Number(durationMs);
const seen = new Set<string>();
let error: string | undefined;
do {
  try {
    seen.add(await keeper.accessToken());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    break;
  }
  if (Number(intervalMs) > 0) await sleep(Number(intervalMs));
} while (Date.now() < end);

process.stdout.write(`${JSON.stringify({ tokens: [...seen], refreshes: keeper.refreshes, error })}\n`);
