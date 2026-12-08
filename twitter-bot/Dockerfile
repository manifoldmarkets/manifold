# AskManifold Twitter bot. Self-contained: doesn't use the monorepo's yarn workspaces.
FROM node:22-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY criteria-guide.md test-tweets.txt ./

# Run as the unprivileged "node" user, which needs to write state.json in /app.
RUN chown node:node /app
USER node

CMD ["node", "src/bot.js"]
