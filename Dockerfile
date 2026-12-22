FROM node:24-bookworm-slim AS build

WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1 \
    API_ORIGIN=http://api:3001

COPY package.json package-lock.json ./

RUN npm ci

COPY tsconfig.json ./
COPY api ./api
COPY web ./web

RUN npm run build && npm prune --omit=dev


FROM node:24-bookworm-slim AS production

WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    API_ORIGIN=http://api:3001

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/next.config.js ./web/
COPY --from=build --chown=node:node /app/web/.next ./web/.next
COPY db/*.sql ./db/

# Fix runtime file permissions
RUN chmod -R a+rX /app

USER node

RUN test -r dist/migrate.js && \
    test -r dist/main.js && \
    test -r web/.next/BUILD_ID && \
    node -e "require('pg')"

CMD ["sh", "-c", "node dist/migrate.js && exec node dist/main.js"]
