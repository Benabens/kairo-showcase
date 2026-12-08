import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Session utilisateur persistée en local par `login.ts` (jamais le compte propriétaire via
 * service_role — un vrai refresh token Supabase, comme la session cookie de l'app).
 *
 * Le fichier est PARTAGÉ : Claude Code, Claude Desktop et plusieurs sessions lancent chacun leur
 * processus stdio sur le même `~/.kairo/mcp-session.json`. Supabase fait tourner le refresh token
 * à chaque renouvellement et, au-delà de sa courte fenêtre de grâce, traite la réutilisation d'un
 * jeton déjà tourné comme un vol : toute la famille est révoquée (incident du 26/10). D'où :
 * - aucun refresh token gardé en mémoire : on relit TOUJOURS le fichier juste avant de renouveler ;
 * - un seul processus renouvelle à la fois (verrou fichier inter-processus, O_EXCL + bail) ;
 * - sous le verrou, si un autre processus a déjà renouvelé, on reprend ses jetons sans rien appeler ;
 * - renouvellement seulement quand le jeton d'accès expire bientôt (marge) ;
 * - écriture atomique (fichier temporaire 0600 + rename), jamais un fichier à moitié écrit.
 */
export interface StoredSession {
  accessToken: string;
  refreshToken: string;
}

export function readSession(file: string): StoredSession | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredSession>;
    if (typeof raw.accessToken === "string" && typeof raw.refreshToken === "string") {
      return { accessToken: raw.accessToken, refreshToken: raw.refreshToken };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Écrit la session de façon atomique, permissions restreintes (0600) : ce fichier vaut un mot de
 * passe. Un lecteur concurrent voit l'ancien contenu ou le nouveau, jamais un mélange.
 */
export function writeSession(file: string, session: StoredSession): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(session, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

// ---------------------------------------------------------------- verrou inter-processus

export interface LockOptions {
  /** Attente maximale pour obtenir le verrou (défaut 15 s). */
  timeoutMs?: number;
  /** Au-delà, un verrou est tenu pour abandonné (processus planté) et repris (défaut 30 s). */
  leaseMs?: number;
}

interface LockBody {
  pid: number;
  at: number;
  nonce: string;
}

function readLock(lockFile: string): LockBody | null {
  try {
    const b = JSON.parse(readFileSync(lockFile, "utf8")) as Partial<LockBody>;
    return typeof b.pid === "number" && typeof b.at === "number" && typeof b.nonce === "string" ? (b as LockBody) : null;
  } catch {
    return null;
  }
}

function lockAgeMs(lockFile: string): number {
  try {
    return Date.now() - statSync(lockFile).mtimeMs;
  } catch {
    return 0; // disparu entre-temps : la prochaine tentative le prendra
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Exécute `fn` sous le verrou `<fichier>.lock` (création exclusive O_EXCL). Un verrou dont le
 * processus n'existe plus, ou plus vieux que le bail, est repris. Le verrou n'est libéré que
 * s'il est encore le nôtre (nonce).
 */
export async function withSessionLock<T>(file: string, fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T> {
  const lockFile = `${file}.lock`;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const leaseMs = opts.leaseMs ?? 30_000;
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + timeoutMs;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  for (;;) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), nonce } satisfies LockBody));
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = readLock(lockFile);
    // Verrou illisible : en cours d'écriture (quelques µs) ou corrompu — son âge sur disque tranche.
    const stale = held ? !alive(held.pid) || Date.now() - held.at > leaseMs : lockAgeMs(lockFile) > leaseMs;
    if (stale) {
      // Ne retire que le verrou jugé abandonné (même nonce), pas un verrou repris entre-temps.
      if (readLock(lockFile)?.nonce === held?.nonce) {
        try {
          unlinkSync(lockFile);
        } catch {}
      }
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error("Session Kairo : verrou de la session occupé trop longtemps par un autre processus.");
    }
    await sleep(15 + Math.floor(Math.random() * 35));
  }

  try {
    return await fn();
  } finally {
    if (readLock(lockFile)?.nonce === nonce) {
      try {
        unlinkSync(lockFile);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------- jetons

/** Expiration (ms depuis l'époque) lue dans le JWT, sans vérifier la signature ; null si illisible. */
export function tokenExpiry(accessToken: string): number | null {
  const claims = tokenClaims(accessToken);
  return typeof claims?.exp === "number" ? claims.exp * 1000 : null;
}

/** Compte (`sub`) porté par le JWT, sans vérifier la signature (la base le vérifie à chaque appel). */
export function tokenSubject(accessToken: string): string | null {
  const claims = tokenClaims(accessToken);
  return typeof claims?.sub === "string" ? claims.sub : null;
}

function tokenClaims(jwt: string): Record<string, unknown> | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Erreur de session : `code` PGRST301 pour que `fromDbError` la classe en `non_autorise`. */
export class SessionError extends Error {
  readonly code = "PGRST301";
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

export interface SessionKeeperOptions {
  file: string;
  supabaseUrl: string;
  anonKey: string;
  /** Renouveler quand le jeton d'accès expire dans moins de `marginMs` (défaut 2 min). */
  marginMs?: number;
  lock?: LockOptions;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface SessionKeeper {
  /** Jeton d'accès valide (renouvelé si besoin, une seule fois pour tous les processus). */
  accessToken(): Promise<string>;
  /** Nombre de renouvellements faits PAR CE PROCESSUS (diagnostic, tests). */
  readonly refreshes: number;
  /** Dernier jeton d'accès adopté par ce processus (de SON compte), même expiré. */
  readonly lastAccessToken: string | null;
}

/**
 * Gardien de la session partagée. Le jeton d'accès vit en mémoire ; le refresh token, jamais :
 * il est relu dans le fichier sous le verrou, au moment de s'en servir.
 */
export function createSessionKeeper(opts: SessionKeeperOptions): SessionKeeper {
  const marginMs = opts.marginMs ?? 120_000;
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetch ?? fetch;
  let current: StoredSession | null = readSession(opts.file);
  let expectedSub: string | null = current ? tokenSubject(current.accessToken) : null;
  let inflight: Promise<string> | null = null;
  let refreshes = 0;

  const fresh = (s: StoredSession | null): boolean => {
    if (!s) return false;
    const exp = tokenExpiry(s.accessToken);
    return exp !== null && exp - now() > marginMs;
  };

  const adopt = (s: StoredSession): string => {
    const sub = tokenSubject(s.accessToken);
    if (expectedSub && sub !== expectedSub) {
      // `npm run login` a écrit la session d'un AUTRE compte : ce processus ne la prend pas.
      throw new SessionError("Session Kairo : le fichier de session appartient désormais à un autre compte. Redémarre le serveur MCP.");
    }
    expectedSub ??= sub;
    current = s;
    return s.accessToken;
  };

  async function refreshUnderLock(): Promise<string> {
    return withSessionLock(
      opts.file,
      async () => {
        const onDisk = readSession(opts.file);
        if (!onDisk) throw new SessionError("Session Kairo absente : relance npm run login --prefix mcp.");
        // Un autre processus a déjà renouvelé : on reprend ses jetons, aucun appel.
        if (fresh(onDisk)) return adopt(onDisk);
        const res = await doFetch(`${opts.supabaseUrl.replace(/\/$/, "")}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: { apikey: opts.anonKey, "content-type": "application/json" },
          body: JSON.stringify({ refresh_token: onDisk.refreshToken }),
        });
        if (!res.ok) {
          let reason = `HTTP ${res.status}`;
          try {
            const body = (await res.json()) as { error_code?: string; error?: string };
            reason = body.error_code ?? body.error ?? reason;
          } catch {}
          if (res.status >= 500 || res.status === 429) {
            throw Object.assign(new Error(`Session Kairo : renouvellement momentanément impossible (${reason}).`), { code: "" });
          }
          throw new SessionError(`Session Kairo refusée au renouvellement (${reason}) : relance npm run login --prefix mcp.`);
        }
        const body = (await res.json()) as { access_token?: string; refresh_token?: string };
        if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") {
          throw new SessionError("Session Kairo : réponse de renouvellement inattendue.");
        }
        const next = { accessToken: body.access_token, refreshToken: body.refresh_token };
        writeSession(opts.file, next);
        refreshes++;
        return adopt(next);
      },
      opts.lock,
    );
  }

  return {
    get refreshes() {
      return refreshes;
    },
    get lastAccessToken() {
      return current && tokenSubject(current.accessToken) === expectedSub ? current.accessToken : null;
    },
    accessToken(): Promise<string> {
      if (current && fresh(current)) return Promise.resolve(current.accessToken);
      // Un autre processus a peut-être déjà renouvelé : simple lecture, sans verrou.
      const onDisk = readSession(opts.file);
      if (onDisk && fresh(onDisk)) {
        try {
          return Promise.resolve(adopt(onDisk));
        } catch (err) {
          return Promise.reject(err);
        }
      }
      // Un seul renouvellement à la fois dans ce processus ; entre processus, le verrou.
      inflight ??= refreshUnderLock().finally(() => {
        inflight = null;
      });
      return inflight;
    },
  };
}
