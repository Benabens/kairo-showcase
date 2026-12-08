/**
 * Horaires cron (5 champs, UTC, forme de Railway) : la dernière heure prévue avant un instant.
 * Sert à l’étape « crons » : un cron dont la dernière exécution est plus vieille que son
 * dernier créneau (plus une marge) n'a pas tourné — le cas de kairo-models-watch, muet du 09/11
 * au 05/12 parce que son horaire avait disparu.
 */

function field(spec: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const [range = "*", stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepRaw === undefined ? lo : max) : Number(b);
    }
    if (![lo, hi, step].every(Number.isInteger) || step < 1 || lo < min || hi > max || lo > hi) {
      throw new Error(`horaire cron illisible : ${spec}`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export interface Schedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

export function parseCron(expr: string): Schedule {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`horaire cron illisible : ${expr}`);
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string];
  const weekdays = field(dow, 0, 7);
  if (weekdays.has(7)) weekdays.add(0);
  return {
    minutes: field(m, 0, 59),
    hours: field(h, 0, 23),
    days: field(dom, 1, 31),
    months: field(mon, 1, 12),
    weekdays,
    dayRestricted: dom !== "*",
    weekdayRestricted: dow !== "*",
  };
}

function matches(s: Schedule, d: Date): boolean {
  if (!s.minutes.has(d.getUTCMinutes()) || !s.hours.has(d.getUTCHours()) || !s.months.has(d.getUTCMonth() + 1)) {
    return false;
  }
  const dom = s.days.has(d.getUTCDate());
  const dow = s.weekdays.has(d.getUTCDay());
  // Règle cron : jour du mois ET jour de semaine restreints = l'un OU l'autre suffit.
  if (s.dayRestricted && s.weekdayRestricted) return dom || dow;
  return dom && dow;
}

/** Le dernier créneau prévu à `at` ou avant (cherché sur 35 jours), ou null. */
export function previousRun(expr: string, at: Date): Date | null {
  const s = parseCron(expr);
  const d = new Date(at);
  d.setUTCSeconds(0, 0);
  for (let i = 0; i < 35 * 24 * 60; i++) {
    if (matches(s, d)) return new Date(d);
    d.setUTCMinutes(d.getUTCMinutes() - 1);
  }
  return null;
}
