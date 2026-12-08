/** Horloge injectée dans `ctx` : les capacités ne lisent jamais `Date` directement (tests déterministes). */
export interface Clock {
  now(): Date;
  /** Date du jour AAAA-MM-JJ (UTC, comme `deadline` en base). */
  today(): string;
}

export const systemClock: Clock = {
  now: () => new Date(),
  today: () => new Date().toISOString().slice(0, 10),
};

export function fixedClock(iso: string): Clock {
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  return { now: () => new Date(d), today: () => d.toISOString().slice(0, 10) };
}
