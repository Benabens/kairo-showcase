/**
 * Icônes publiques du serveur (`mcp/public/`, copiées du logo de l'app) : `/favicon.ico`,
 * `/icon.svg`, `/icon-512.png`. Lues une fois au démarrage, servies avec un cache long (un
 * changement de logo = nouveau déploiement). Publiques comme le document RFC 9728 : ni compte, ni
 * contrôle d'Origin (un annuaire ou un client web les affiche depuis son propre domaine).
 */
import { readFileSync } from "node:fs";

export interface Icon {
  body: Buffer;
  type: string;
}

const FILES: Record<string, string> = {
  "/favicon.ico": "image/x-icon",
  "/icon.svg": "image/svg+xml",
  "/icon-512.png": "image/png",
};

/** `mcp/public/` depuis `src/transport/http/` (tsx) comme depuis `dist/transport/http/` (image). */
const PUBLIC_DIR = new URL("../../../public/", import.meta.url);

/** Icônes présentes ; un fichier absent est simplement non servi (404), jamais un refus de démarrer. */
export function loadIcons(dir: URL = PUBLIC_DIR): Map<string, Icon> {
  const out = new Map<string, Icon>();
  for (const [path, type] of Object.entries(FILES)) {
    try {
      out.set(path, { body: readFileSync(new URL(path.slice(1), dir)), type });
    } catch {
      // absent : non servi
    }
  }
  return out;
}

export const ICON_HEADERS = {
  "cache-control": "public, max-age=604800, immutable",
  "access-control-allow-origin": "*",
  // Le SVG est servi tel quel : aucun script ne doit pouvoir s'y exécuter s'il est ouvert seul.
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
} as const;
