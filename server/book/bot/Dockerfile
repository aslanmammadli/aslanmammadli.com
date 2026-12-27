FROM node:22-bookworm-slim
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms PATH=/app/node_modules/.bin:$PATH
COPY package.json ./
RUN npm install --omit=dev && npx playwright install --with-deps chromium --no-shell \
 && apt-get install -y --no-install-recommends xvfb xauth tini && rm -rf /var/lib/apt/lists/*
COPY bot.js captions.js ./
USER node
ENTRYPOINT ["tini", "--", "xvfb-run", "-a", "-s", "-screen 0 1280x720x24", "node", "bot.js"]
