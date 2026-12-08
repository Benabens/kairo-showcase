import type { NextConfig } from "next";

// Pas de nonce global tant que l'App Router injecte ses scripts inline. La CSP
// autorise donc l'inline, mais refuse plugins, iframes et origines de script
// tierces — à une exception près, le défi anti-robot de la page de connexion.
// Gemini est appelé côté serveur et n'a pas à figurer ici.
const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  // Connexion Google et magic link : l'action serveur du formulaire redirige vers
  // Supabase Auth puis Google. Soumis avant l'hydratation, c'est un POST natif dont
  // Chrome contrôle aussi les redirections — d'où ces deux origines.
  "form-action 'self' https://*.supabase.co https://accounts.google.com",
  // 'unsafe-eval' : seulement en développement (rechargement à chaud de Next).
  // challenges.cloudflare.com : défi anti-robot de /login (Turnstile, lib/captcha.ts) — son
  // script et son cadre, rien d'autre. Sans clé de site, la page ne le charge pas.
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`,
  "frame-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
  "worker-src 'self' blob:",
].join("; ");

// Le moteur Python du mode « S'entraîner » (Entretiens) : un Web Worker qui charge Pyodide
// depuis jsDelivr et compile du WebAssembly. Ces droits sont donnés à CE fichier seulement —
// un worker suit la CSP de son propre script — ; la page garde la sienne, sans jsDelivr ni
// 'wasm-unsafe-eval'. Le worker ne parle qu'à jsDelivr : ni l'app, ni Supabase.
const pythonWorkerPolicy = [
  "default-src 'none'",
  "script-src https://cdn.jsdelivr.net 'wasm-unsafe-eval'",
  "connect-src https://cdn.jsdelivr.net",
].join("; ");

const nextConfig: NextConfig = {
  experimental: {
    // Chaque écran déjà vu ou préchargé reste 30 s dans le navigateur : y revenir ne repasse pas par
    // le serveur. `static` borne aussi les préchargements complets (survol, 5 min par défaut). Toute
    // écriture du compte vide ce cache sur-le-champ : lib/screen-cache.ts.
    staleTimes: { dynamic: 30, static: 30 },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      // Après la règle générale : pour une même clé, la dernière règle qui correspond l'emporte.
      {
        source: "/practice/python-worker.js",
        headers: [{ key: "Content-Security-Policy", value: pythonWorkerPolicy }],
      },
    ];
  },
  // Entraînement (28/10/2026) : la banque de questions et la préparation par entreprise ont quitté
  // Entretiens pour leur propre espace. Les anciennes adresses (liens gardés, À faire, rappels) y
  // mènent ; la requête (filtres) suit. La plus précise d'abord.
  async redirects() {
    return [
      // La page MCP vit sur la landing depuis le 27/11/2026 (EN /mcp, FR /fr/mcp) : l'ancienne page de l'app (liens partagés,
      // annuaires, resource_documentation du serveur MCP) et « Connecter Kairo à Claude » (16/11) y mènent. Le guide Markdown
      // (/mcp.md), llms.txt et la fiche du serveur restent servis ici.
      { source: "/mcp", destination: "https://kairocareer.app/mcp", permanent: true },
      { source: "/aide/claude", destination: "https://kairocareer.app/mcp", permanent: true },
      // Ancienne aide de l'extension (copilote retiré le 02/12/2026) : l'extension installée et sa fiche du Store y renvoient.
      { source: "/aide/extension", destination: "https://kairocareer.app/fr/mcp", permanent: true },
      { source: "/entretiens/questions/entrainement", destination: "/entrainement/serie", permanent: true },
      { source: "/entretiens/questions/:id", destination: "/entrainement/questions/:id", permanent: true },
      { source: "/entretiens/questions", destination: "/entrainement/questions", permanent: true },
      { source: "/entretiens/preparation/:path*", destination: "/entrainement/preparation/:path*", permanent: true },
    ];
  },
  async rewrites() {
    return {
      // Capture : au téléphone, /capture sert la page légère hors shell (pas de
      // bootstrap des 15 000 offres) ; ailleurs, la page Capture du shell (sidebar).
      // L'adresse reste /capture (raccourci PWA, partage de texte).
      beforeFiles: [
        {
          source: "/capture",
          has: [{ type: "header", key: "user-agent", value: ".*(iPhone|iPod|Android.*Mobile|Windows Phone).*" }],
          destination: "/capture/rapide",
        },
      ],
    };
  },
};

export default nextConfig;
