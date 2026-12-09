FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DB_FILE=/data/scran.db
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
COPY scripts ./scripts
COPY docs/phone-agent-functions.json ./docs/phone-agent-functions.json
COPY data/menu.seed.json ./data/menu.seed.json
VOLUME /data
EXPOSE 3000
CMD ["node", "--no-warnings", "server/index.js"]
