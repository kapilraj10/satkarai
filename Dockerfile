FROM node:24-bookworm-slim
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package*.json ./
RUN npm ci
COPY . .
ENV API_ORIGIN=http://api:3001
RUN npm run build && npm prune --omit=dev && chown -R node:node web/.next
ENV NODE_ENV=production
USER node
CMD ["node","dist/main.js"]
