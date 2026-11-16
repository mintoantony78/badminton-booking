# One image serves both the API and the React app. Configure it entirely
# through environment variables (see api/.env.example); run the migration once
# against the database before first start, e.g.
#   docker run --rm --env-file api/.env badminton node --import tsx scripts/migrate.ts

FROM node:20-alpine AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:20-alpine
WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
RUN npm ci
COPY api/ ./
RUN npm run build && npm prune --omit=dev && npm install --no-save tsx
COPY --from=web /app/web/dist /app/web/dist
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web/dist
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
