/**
 * Journal structuré du serveur MCP : une ligne JSON par événement, sur **stderr** (stdout est le
 * canal du protocole en stdio — y écrire casserait la session). Le `notifications/message` de MCP
 * (fonction « Logging », dépréciée en 2026-07-28) n'est jamais émis : stderr + OpenTelemetry.
 *
 * Règle Kairo (CLAUDE.md « journal = logEvent ») : jamais d'e-mail, jamais de contenu (arguments
 * d'outil, texte d'offre, réponse d'élicitation). Le compte n'apparaît que haché (`user`).
 */
import { createHash } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Champs autorisés : volontairement des scalaires (pas d'objet libre où glisserait un contenu). */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Logger enfant : ses champs s'ajoutent à chaque ligne (trace_id, méthode, outil…). */
  child(fields: LogFields): Logger;
}

export type LogSink = (line: string) => void;

export function createLogger(opts: { level?: LogLevel; sink?: LogSink; base?: LogFields } = {}): Logger {
  const min = ORDER[opts.level ?? "info"];
  const sink: LogSink = opts.sink ?? ((line) => process.stderr.write(`${line}\n`));
  const base = opts.base ?? {};
  const emit = (level: LogLevel, msg: string, fields?: LogFields) => {
    if (ORDER[level] < min) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...base, ...fields }));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (fields) => createLogger({ level: opts.level, sink, base: { ...base, ...fields } }),
  };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};

export function levelFromEnv(value: string | undefined): LogLevel {
  return value === "debug" || value === "warn" || value === "error" ? value : "info";
}

/** Identifiant de compte pour le journal : haché, stable, non réversible en pratique (12 hex). */
export function userTag(userId: string): string {
  return createHash("sha256").update(`kairo-mcp:${userId}`).digest("hex").slice(0, 12);
}
