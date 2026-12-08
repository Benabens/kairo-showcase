/**
 * Contrat d'un transport : il décode, résout le compte, remet une `Envelope` au moteur
 * (`engine.handle`) et renvoie le résultat. Il ne connaît ni les outils ni les ères du protocole
 * au-delà de ce qu'exige son cadrage (en-têtes HTTP `Mcp-Method` / `Mcp-Name`, par exemple).
 */
export interface TransportBinding {
  readonly kind: "stdio" | "http";
  /** Adresse d'écoute (HTTP) ou description (stdio), pour le journal. */
  readonly address: string;
  close(): Promise<void>;
}
