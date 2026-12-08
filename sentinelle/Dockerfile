# Sentinelle de Kairo — service cron Railway « kairo-sentinelle » (projet `kairo` EXISTANT,
# EU West), toutes les heures. Contexte de build = le dossier `sentinelle/` (répertoire
# racine du service), config `sentinelle/railway.json`. Mise en service : docs/SENTINELLE.md.
#
# Image Playwright officielle À LA MÊME VERSION que le paquet `playwright` (1.63.0) : Chromium et
# ses bibliothèques y sont déjà. Aucun secret dans l'image : tout passe par les variables du service.

FROM mcr.microsoft.com/playwright:v1.63.0-noble AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --include=dev explicite : un NODE_ENV=production hérité purgerait typescript.
RUN npm ci --include=dev --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM mcr.microsoft.com/playwright:v1.63.0-noble
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY --from=build --chown=pwuser:pwuser /app/package.json ./package.json
COPY --from=build --chown=pwuser:pwuser /app/node_modules ./node_modules
COPY --from=build --chown=pwuser:pwuser /app/dist ./dist
USER pwuser
# Forme exec : node est le processus 1. Un passage dure 1 à 6 min ; délai propre dans le code
# (SENTINELLE_DEADLINE_MIN, 12 min par défaut) : Railway ne coupe jamais un cron qui traîne.
CMD ["node", "dist/main.js"]
