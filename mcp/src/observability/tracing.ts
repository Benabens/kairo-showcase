/**
 * Traces : interface minimale calquée sur OpenTelemetry (span, attributs, statut), sans dépendre
 * de `@opentelemetry/api` en phase 1. Le contexte arrive dans le `_meta` de la requête
 * (`traceparent` / `tracestate` / `baggage`, SEP-414, W3C Trace Context) et chaque requête MCP
 * ouvre un span enfant. Phase 3 : un adaptateur OTel (`createOtelTracer`) remplace `logTracer`
 * sans toucher aux capacités — elles ne voient que `ctx.trace`.
 */
import { randomBytes } from "node:crypto";
import type { TraceContext } from "../core/protocol.js";
import type { LogFields, Logger } from "./logger.js";

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  setAttribute(key: string, value: string | number | boolean): void;
  /** Marque le span en erreur (code Kairo seulement, jamais le message d'un contenu). */
  fail(code: string): void;
  end(): void;
  /** `traceparent` W3C à propager vers un appel sortant (Supabase, worker…). */
  traceparent(): string;
}

export interface Tracer {
  startSpan(name: string, attrs?: SpanAttributes, parent?: TraceContext | Span): Span;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function parseTraceparent(v: string | undefined): { traceId: string; parentId: string; flags: string } | null {
  if (!v) return null;
  const m = TRACEPARENT.exec(v.trim().toLowerCase());
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1], parentId: m[2], flags: m[3] };
}

function isSpan(p: TraceContext | Span | undefined): p is Span {
  return typeof (p as Span | undefined)?.spanId === "string";
}

/**
 * Traceur par défaut : génère des identifiants W3C, hérite du `traceparent` reçu, et écrit la fin
 * de chaque span dans le journal (niveau debug, durée). Suffisant pour corréler une requête de
 * Claude à ses lignes de journal ; OTel complet en phase 3.
 */
export function logTracer(log: Logger): Tracer {
  return {
    startSpan(name, attrs = {}, parent) {
      let traceId: string;
      let parentId: string | undefined;
      let flags = "01";
      if (isSpan(parent)) {
        traceId = parent.traceId;
        parentId = parent.spanId;
      } else {
        const p = parseTraceparent(parent?.traceparent);
        traceId = p?.traceId ?? randomBytes(16).toString("hex");
        parentId = p?.parentId;
        flags = p?.flags ?? "01";
      }
      const spanId = randomBytes(8).toString("hex");
      const started = performance.now();
      const fields: LogFields = { ...attrs };
      let status = "ok";
      let ended = false;
      return {
        traceId,
        spanId,
        setAttribute(k, v) {
          fields[k] = v;
        },
        fail(code) {
          status = "error";
          fields["error.code"] = code;
        },
        end() {
          if (ended) return;
          ended = true;
          log.debug(`span ${name}`, {
            trace_id: traceId,
            span_id: spanId,
            parent_span_id: parentId,
            status,
            duration_ms: Math.round((performance.now() - started) * 10) / 10,
            ...fields,
          });
        },
        traceparent: () => `00-${traceId}-${spanId}-${flags}`,
      };
    },
  };
}
