# One image serves both the API and the web app. Configure it entirely through
# environment variables (see api/.env.example); run `npm run migrate` once
# against the database before first start, e.g.
#   docker run --rm --env-file api/.env badminton node --import tsx scripts/migrate.ts
FROM node:20-alpine
WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
RUN npm ci
COPY api/ ./
RUN npm run build && npm prune --omit=dev && npm install --no-save tsx
COPY web/ /app/web/
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
