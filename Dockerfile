FROM node:22-slim

WORKDIR /usr/src/app

# Copy package manifests first for layer caching
COPY package*.json ./

RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY . .

ENV NODE_ENV=production
ENV KYB_DATA_DIR=/usr/src/app/data/live
ENV APIFY_MEMORY_MBYTES=256

# Sync official public-domain government sanctions lists into the image at build time.
# If an isolated offline build cannot reach upstream gov feeds, production sanctions
# endpoints will safely refuse to bill (HTTP 503) until synced or ALLOW_FIXTURE_SANCTIONS=true.
RUN npm run sync:sanctions || echo "WARN: Build-time sanctions sync failed; run 'npm run sync:sanctions' before production traffic."

EXPOSE 8080

CMD ["npm", "run", "start:actor"]
