/**
 * Faux client Supabase pour les tests : un moteur de filtre en mémoire qui comprend le sous-
 * ensemble du query-builder PostgREST utilisé par `kairo/queries.ts` (eq, neq, gte, lte, is, not,
 * ilike, or, order, limit, maybeSingle, l'embed `alias:table!fk(colonnes)`). Pas une maquette
 * d'appels : les filtres sont vraiment appliqués aux fixtures, pour exercer la même logique que
 * la vraie requête enverrait à Postgres.
 */

export type FakeDb = Record<string, Record<string, unknown>[]>;

type Row = Record<string, unknown>;
type OrderSpec = { col: string; ascending: boolean };
type EmbedSpec = { alias: string; table: string; fkCol: string };

function escapeRegex(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Motif `ilike` (`%`, `_`, échappés en `\%`/`\_`) → expression régulière insensible à la casse. */
function likePatternToRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) {
      out += escapeRegex(pattern[++i]);
      continue;
    }
    if (c === "%") {
      out += ".*";
      continue;
    }
    if (c === "_") {
      out += ".";
      continue;
    }
    out += escapeRegex(c);
  }
  return new RegExp(`^${out}$`, "is");
}

/** `title.ilike."%mot%",company.ilike."%mot%"` → [{col, pattern}] (comme construit par `.or()`). */
function parseOrExpr(expr: string): { col: string; pattern: string }[] {
  return expr.split(",").map((piece) => {
    const firstDot = piece.indexOf(".");
    const secondDot = piece.indexOf(".", firstDot + 1);
    const col = piece.slice(0, firstDot);
    const raw = piece.slice(secondDot + 1);
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    return { col, pattern: unquoted.replace(/\\(.)/g, "$1") };
  });
}

/** `alias:table!fkCol(colonnes)` → la jointure à simuler (seule forme utilisée par le repo). */
function parseEmbed(cols: string): EmbedSpec | null {
  const m = cols.match(/(\w+):(\w+)!(\w+)\(/);
  return m ? { alias: m[1], table: m[2], fkCol: m[3] } : null;
}

/** Nulls toujours en fin, quel que soit le sens : suffisant pour les tris du repo (score, deadline). */
function compareValues(a: unknown, b: unknown, ascending: boolean): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (a < b) return ascending ? -1 : 1;
  return ascending ? 1 : -1;
}

class FakeQuery<T> implements PromiseLike<{ data: T | null; error: null }> {
  protected filters: ((row: Row) => boolean)[] = [];
  protected orderings: OrderSpec[] = [];
  protected limitN: number | null = null;
  protected offsetN = 0;
  protected singleRow = false;
  protected embed: EmbedSpec | null = null;

  constructor(
    protected rows: Row[],
    protected db: FakeDb,
  ) {}

  select(cols: string): this {
    this.embed = parseEmbed(cols);
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  neq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] !== val);
    return this;
  }
  gte(col: string, val: unknown): this {
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && (r[col] as never) >= (val as never));
    return this;
  }
  lte(col: string, val: unknown): this {
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && (r[col] as never) <= (val as never));
    return this;
  }

  lt(col: string, val: unknown): this {
    this.filters.push((r) => r[col] !== null && r[col] !== undefined && (r[col] as never) < (val as never));
    return this;
  }
  is(col: string, val: unknown): this {
    this.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
    return this;
  }
  not(col: string, _op: string, val: unknown): this {
    this.filters.push((r) => !(val === null ? r[col] === null || r[col] === undefined : r[col] === val));
    return this;
  }
  ilike(col: string, pattern: string): this {
    const re = likePatternToRegex(pattern);
    this.filters.push((r) => typeof r[col] === "string" && re.test(r[col] as string));
    return this;
  }
  or(expr: string): this {
    const cursor = /^updated_at\.lt\.([^,]+),and\(updated_at\.eq\.([^,]+),id\.gt\.([^)]+)\)$/.exec(expr);
    if (cursor) {
      const [, before, same, afterId] = cursor;
      this.filters.push((r) => String(r.updated_at) < before || (r.updated_at === same && String(r.id) > afterId));
      return this;
    }
    const conds = parseOrExpr(expr);
    this.filters.push((r) => conds.some((c) => typeof r[c.col] === "string" && likePatternToRegex(c.pattern).test(r[c.col] as string)));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }): this {
    this.orderings.push({ col, ascending: opts?.ascending ?? true });
    return this;
  }
  limit(n: number): this {
    this.limitN = n;
    return this;
  }
  /** Page PostgREST (`from`..`to` inclus), comme `Range` : à combiner avec `order` pour un ordre stable. */
  range(from: number, to: number): this {
    this.offsetN = from;
    this.limitN = to - from + 1;
    return this;
  }
  maybeSingle(): this {
    this.singleRow = true;
    return this;
  }

  in(col: string, vals: unknown[]): this {
    this.filters.push((r) => vals.includes(r[col]));
    return this;
  }

  protected materialize(): Row[] {
    let result = this.rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.orderings.length > 0) {
      result = [...result].sort((a, b) => {
        for (const o of this.orderings) {
          const c = compareValues(a[o.col], b[o.col], o.ascending);
          if (c !== 0) return c;
        }
        return 0;
      });
    }
    if (this.limitN !== null || this.offsetN)
      result = result.slice(this.offsetN, this.limitN === null ? undefined : this.offsetN + this.limitN);
    if (this.embed) {
      const { alias, table, fkCol } = this.embed;
      result = result.map((r) => ({ ...r, [alias]: (this.db[table] ?? []).find((o) => o.id === r[fkCol]) ?? null }));
    }
    return result;
  }

  then<R1 = { data: T | null; error: null }, R2 = never>(
    onfulfilled?: ((value: { data: T | null; error: null }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    const rows = this.materialize();
    const data = (this.singleRow ? (rows[0] ?? null) : rows) as T | null;
    return Promise.resolve({ data, error: null }).then(onfulfilled ?? undefined, onrejected ?? undefined);
  }
}

// ---------------------------------------------------------------- écritures (module B)

/** Erreur au format PostgREST (`code` SQLSTATE ou `PGRST…`). */
export interface FakeDbError {
  code: string;
  message: string;
}

export type FakeOp = "select" | "insert" | "update" | "upsert" | "delete" | "rpc";

export interface FakeClientOptions {
  /**
   * Fonctions SQL appelables par `.rpc(nom, args)` : elles lisent / écrivent `db` comme la vraie
   * fonction et rendent `data`, ou `{ error }` pour simuler un refus de la base.
   */
  rpc?: Record<string, (args: Record<string, unknown>, db: FakeDb) => unknown>;
  /**
   * Refus de la base AVANT l'opération (table absente `PGRST205`, contrainte `23505`, RLS
   * `42501`…) : rendre une erreur la fait échouer sans rien écrire, comme une transaction annulée.
   */
  fault?(op: FakeOp, table: string, payload: unknown, db: FakeDb): FakeDbError | undefined;
  /** Horloge des `created_at` / `updated_at` posés par les déclencheurs (défaut : l'heure réelle). */
  now?(): string;
  /** Clés étrangères `on delete cascade` : les lignes enfants qui partent avec un parent supprimé. */
  cascade?: Record<string, { table: string; column: string }[]>;
}

type Outcome = { rows: Row[]; error: FakeDbError | null; scalar?: unknown };

/**
 * Écriture (insert / upsert / update / delete) ou appel de fonction : mêmes filtres que la lecture
 * (`eq`, `is`, `in`…), puis l'effet, décidé UNE fois (lire deux fois le résultat ne rejoue rien).
 */
class FakeWrite<T> extends FakeQuery<T> {
  private returning = false;
  private mode: "many" | "single" | "maybe" = "many";
  private memo: Outcome | undefined;

  constructor(
    rows: Row[],
    db: FakeDb,
    private readonly effect: (matched: Row[]) => Outcome,
  ) {
    super(rows, db);
  }
  override select(_cols?: string): this {
    this.returning = true;
    return this;
  }
  single(): this {
    this.mode = "single";
    return this;
  }
  override maybeSingle(): this {
    this.mode = "maybe";
    return this;
  }
  override then<R1 = { data: T | null; error: null }, R2 = never>(
    onfulfilled?: ((value: { data: T | null; error: null }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    this.memo ??= this.effect(this.rows.filter((r) => this.filters.every((f) => f(r))));
    const { rows, error, scalar } = this.memo;
    let out: { data: unknown; error: FakeDbError | null };
    if (error) out = { data: null, error };
    else if (scalar !== undefined) out = { data: scalar, error: null };
    else if (this.mode === "single" && rows.length !== 1) out = { data: null, error: { code: "PGRST116", message: "single row expected" } };
    else if (this.mode !== "many") out = { data: rows[0] ?? null, error: null };
    else out = { data: this.returning ? rows : null, error: null };
    return Promise.resolve(out as { data: T | null; error: null }).then(onfulfilled ?? undefined, onrejected ?? undefined);
  }
}

/**
 * Client minimal : `.from(table)` (lecture : `kairo/queries.ts` ; écriture : module B,
 * `kairo/ecritures.ts`) et `.rpc(nom, args)`. Les déclencheurs utiles sont simulés : `id`,
 * `created_at` posés à l'insertion, `updated_at` à chaque écriture (`touch_updated_at`).
 * Le cast en `SupabaseClient` est local aux tests.
 */
export function createFakeClient(db: FakeDb, opts: FakeClientOptions = {}) {
  const now = () => opts.now?.() ?? new Date().toISOString();
  const tableOf = (name: string): Row[] => {
    db[name] ??= [];
    return db[name];
  };
  const refused = (op: FakeOp, table: string, payload: unknown): Outcome | null => {
    const error = opts.fault?.(op, table, payload, db);
    return error ? { rows: [], error } : null;
  };
  const client = {
    /** Schéma hors `public` (Réseau : `sb.schema("reseau")`) : ses tables vivent sous la clé `reseau.<table>`. */
    schema(name: string) {
      return { from: (table: string) => client.from(name === "public" ? table : `${name}.${table}`), rpc: client.rpc };
    },
    from(table: string) {
      return {
        select(cols: string): FakeQuery<unknown> {
          const error = opts.fault?.("select", table, null, db);
          if (error) return new FakeWrite<unknown>([], db, () => ({ rows: [], error })).select(cols);
          return new FakeQuery<unknown>(db[table] ?? [], db).select(cols);
        },
        insert(values: Row | Row[]) {
          const list = Array.isArray(values) ? values : [values];
          return new FakeWrite<unknown>([], db, () => {
            const no = refused("insert", table, list);
            if (no) return no;
            const rows = tableOf(table);
            const stamped = list.map((v) => ({ id: globalThis.crypto.randomUUID(), created_at: now(), updated_at: now(), ...v }));
            if (stamped.some((r) => rows.some((x) => x.id === r.id))) {
              return { rows: [], error: { code: "23505", message: "duplicate key value violates unique constraint (id)" } };
            }
            rows.push(...stamped);
            return { rows: stamped, error: null };
          });
        },
        upsert(values: Row | Row[], o: { onConflict?: string } = {}) {
          const list = Array.isArray(values) ? values : [values];
          const key = o.onConflict ?? "id";
          return new FakeWrite<unknown>([], db, () => {
            const no = refused("upsert", table, list);
            if (no) return no;
            const rows = tableOf(table);
            const out = list.map((v) => {
              const hit = rows.find((x) => x[key] === v[key]);
              if (hit) return Object.assign(hit, v, { updated_at: now() });
              const row = { id: globalThis.crypto.randomUUID(), created_at: now(), updated_at: now(), ...v };
              rows.push(row);
              return row;
            });
            return { rows: out, error: null };
          });
        },
        update(patch: Row) {
          return new FakeWrite<unknown>(tableOf(table), db, (matched) => {
            const no = refused("update", table, patch);
            if (no) return no;
            for (const r of matched) Object.assign(r, patch, "updated_at" in r ? { updated_at: now() } : {});
            return { rows: matched, error: null };
          });
        },
        delete() {
          return new FakeWrite<unknown>(tableOf(table), db, (matched) => {
            const no = refused("delete", table, null);
            if (no) return no;
            db[table] = tableOf(table).filter((r) => !matched.includes(r));
            const gone = new Set(matched.map((r) => r.id));
            for (const child of opts.cascade?.[table] ?? []) {
              db[child.table] = tableOf(child.table).filter((r) => !gone.has(r[child.column]));
            }
            return { rows: matched, error: null };
          });
        },
      };
    },
    rpc(name: string, args: Record<string, unknown> = {}) {
      return new FakeWrite<unknown>([], db, () => {
        const no = refused("rpc", name, args);
        if (no) return no;
        const handler = opts.rpc?.[name];
        if (!handler) return { rows: [], error: { code: "PGRST202", message: `Could not find the function public.${name}` } };
        const out = handler(args, db);
        if (out && typeof out === "object" && !Array.isArray(out) && "error" in out && (out as { error?: unknown }).error) {
          return { rows: [], error: (out as { error: FakeDbError }).error };
        }
        return Array.isArray(out) ? { rows: out as Row[], error: null } : { rows: [], error: null, scalar: out ?? null };
      }).select(); // une fonction rend toujours son résultat (pas besoin de `.select()` comme une écriture)
    },
  };
  return client;
}
