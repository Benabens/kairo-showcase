/**
 * L'état chiffré, dans le bucket Railway `kairo-sentinelle-state` (S3, adresses « virtual-hosted »,
 * identifiants par références de variables : personne ne les recopie). Sans bucket ou sans clé,
 * un état en mémoire : le passage tourne, mais chaque passage repart d'une série vide, donc
 * n'alerte jamais avec `SENTINELLE_FAILS_BEFORE_ALERT` ≥ 2 (seul le résumé du jour, à son heure,
 * montre les échecs) et refait ses sessions par e-mail — c'est dit dans l'étape `history`.
 *
 * Le même bucket garde la capture d'une panne (`captures/…png`, 8 jours au plus, purgées ici :
 * Railway n'a pas de règle de cycle de vie) ; l'e-mail en donne un lien signé de 7 jours au lieu
 * d'une pièce jointe de près de 2 Mo. Sans bucket, pas de capture gardée : l'e-mail le dit.
 */
import { AwsClient } from "aws4fetch";
import type { Config } from "./config.js";
import { decryptState, emptyState, encryptState, type State } from "./state.js";

export interface Store {
  readonly durable: boolean;
  load(): Promise<State>;
  save(state: State): Promise<void>;
  /** Garde une capture et rend un lien signé pour la lire ; null sans bucket. */
  keepCapture(name: string, png: Buffer, now: Date): Promise<string | null>;
}

const OBJECT_KEY = "sentinelle/state-v1.bin";
const CAPTURES = "captures/";
export const CAPTURE_LINK_SECONDS = 7 * 24 * 3600;
const CAPTURE_KEEP_MS = 8 * 24 * 3600_000;

/** « 20261124-0817-email-link.png » : le jour, l'heure (UTC) et l'étape, rien d'autre. */
export function captureName(step: string, now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 16).replace(":", "")}-${step}.png`;
}

/** Les clés d'une réponse ListObjectsV2 plus vieilles que `before` (forme XML de S3). */
export function staleKeys(xml: string, before: Date): string[] {
  return [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)]
    .map((m) => ({ key: /<Key>([^<]+)<\/Key>/.exec(m[1] ?? "")?.[1], at: /<LastModified>([^<]+)<\/LastModified>/.exec(m[1] ?? "")?.[1] }))
    .filter((o): o is { key: string; at: string } => Boolean(o.key && o.at) && Date.parse(o.at as string) < before.getTime())
    .map((o) => o.key);
}

export class BucketStore implements Store {
  readonly durable = true;
  private readonly aws: AwsClient;
  private readonly objectUrl: string;
  private readonly base: string;

  constructor(
    bucket: NonNullable<Config["bucket"]>,
    private readonly key: Buffer,
  ) {
    this.aws = new AwsClient({
      accessKeyId: bucket.accessKeyId,
      secretAccessKey: bucket.secretAccessKey,
      region: bucket.region,
      service: "s3",
    });
    const endpoint = new URL(bucket.endpoint);
    this.base = `${endpoint.protocol}//${bucket.name}.${endpoint.host}`;
    this.objectUrl = `${this.base}/${OBJECT_KEY}`;
  }

  async keepCapture(name: string, png: Buffer, now: Date): Promise<string | null> {
    const url = `${this.base}/${CAPTURES}${encodeURIComponent(name)}`;
    const put = await this.aws.fetch(url, {
      method: "PUT",
      body: new Uint8Array(png),
      headers: { "content-type": "image/png" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!put.ok) throw new Error(`bucket : capture ${put.status}`);
    await this.purgeCaptures(now).catch(() => undefined); // au mieux : la capture est gardée
    const link = new URL(url);
    link.searchParams.set("X-Amz-Expires", String(CAPTURE_LINK_SECONDS));
    const signed = await this.aws.sign(link.toString(), { method: "GET", aws: { signQuery: true } });
    return signed.url;
  }

  private async purgeCaptures(now: Date): Promise<void> {
    const res = await this.aws.fetch(`${this.base}/?list-type=2&prefix=${encodeURIComponent(CAPTURES)}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return;
    for (const key of staleKeys(await res.text(), new Date(now.getTime() - CAPTURE_KEEP_MS))) {
      await this.aws.fetch(`${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(15_000),
      });
    }
  }

  async load(): Promise<State> {
    const res = await this.aws.fetch(this.objectUrl, { method: "GET", signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return emptyState();
    if (!res.ok) throw new Error(`bucket : lecture ${res.status}`);
    try {
      return decryptState(Buffer.from(await res.arrayBuffer()), this.key);
    } catch {
      // Clé changée ou objet abîmé : on repart de zéro plutôt que de s'arrêter.
      return emptyState();
    }
  }

  async save(state: State): Promise<void> {
    const body = new Uint8Array(encryptState(state, this.key));
    const res = await this.aws.fetch(this.objectUrl, {
      method: "PUT",
      body,
      headers: { "content-type": "application/octet-stream" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`bucket : écriture ${res.status}`);
  }
}

export class MemoryStore implements Store {
  readonly durable = false;
  constructor(private state: State = emptyState()) {}
  async load(): Promise<State> {
    return structuredClone(this.state);
  }
  async save(state: State): Promise<void> {
    this.state = structuredClone(state);
  }
  async keepCapture(): Promise<string | null> {
    return null;
  }
}

export function storeFor(cfg: Config): Store {
  return cfg.bucket && cfg.stateKey ? new BucketStore(cfg.bucket, cfg.stateKey) : new MemoryStore();
}
