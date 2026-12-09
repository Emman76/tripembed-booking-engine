FROM node:24.5.0-bookworm-slim AS assets
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json ./
COPY web ./web
COPY src/appearance.ts ./src/appearance.ts
RUN npm run build

FROM node:24.5.0-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /app/data && chown node:node /app/data
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY --from=assets /app/dist ./dist
USER node
ENV APP_HOST=0.0.0.0 APP_PORT=3000
EXPOSE 3000
CMD ["node", "src/server.ts"]
