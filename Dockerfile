FROM node:22-bookworm-slim AS dependencies
ENV PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TZ=Europe/Warsaw \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    XDG_CONFIG_HOME=/tmp/librus/config \
    XDG_CACHE_HOME=/tmp/librus/cache \
    HOME=/tmp/librus
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ca-certificates tzdata util-linux \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json browser_worker.js query.js telegram.js telegram-cli.js \
    bot-runtime.js bot-commands.js bot-settings.js originals.js load-time.js \
    announcement-pipeline.js llm.js llm-cli.js school-monitoring.js run-summary.js grades.js ./
COPY config/announcement-policy.pl.json ./config/
COPY prompts/extract.pl.txt prompts/filter.pl.txt prompts/summarize.pl.txt \
    prompts/translate.pl.txt prompts/verify.pl.txt prompts/repair.pl.txt \
    prompts/repair-summary.pl.txt ./prompts/
COPY docker/entrypoint.sh /usr/local/bin/librus-entrypoint
RUN chmod 0555 /usr/local/bin/librus-entrypoint
USER node
ENTRYPOINT ["/bin/bash", "/usr/local/bin/librus-entrypoint"]
CMD ["bot"]
