# The api folder is the whole site — the API and the committed React build in
# api/public — so the image is just that folder and its runtime dependencies.
# Configure it with environment variables (see api/.env.example), and run the
# migration once against the database before first start:
#   docker run --rm --env-file api/.env badminton npm run migrate
FROM node:20-alpine
WORKDIR /app
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev
COPY api/ ./
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
