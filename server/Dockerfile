ARG BUN_VERSION=1.3.14

FROM oven/bun:${BUN_VERSION}-debian AS dependencies

WORKDIR /app

# Chromium is provided by the runtime image, so do not download Puppeteer's
# bundled browser while installing production dependencies.
ENV PUPPETEER_SKIP_DOWNLOAD=true

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production


FROM oven/bun:${BUN_VERSION}-debian AS runtime

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
        ca-certificates \
        chromium-headless-shell \
        fonts-liberation \
        fonts-noto-color-emoji \
        tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3465 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-headless-shell

COPY --from=dependencies /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun src ./src
RUN mkdir -p /app/data && chown bun:bun /app/data

USER bun

EXPOSE 3465

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const port = process.env.PORT ?? '3465'; const response = await fetch(`http://127.0.0.1:${port}/healthz`); if (!response.ok) process.exit(1);"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "run", "start"]
