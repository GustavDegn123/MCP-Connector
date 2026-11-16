# --- Build: kompilér TypeScript (dist/ ligger ikke i git, så den bygges her) ---
FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/
RUN npm run build

# --- Runtime: kun production-dependencies, kompileret kode og statiske filer ---
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist/ dist/
COPY public/ public/
EXPOSE 3000
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
