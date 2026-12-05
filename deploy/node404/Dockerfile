# ReelForge runtime image for node404 (linux/arm64). One image serves api, worker, web and migrate.
# Built by .github/workflows/deploy.yml and pushed to ghcr.io/imtusharsingh/reelforge-app:<sha>.
FROM node:24.22.2-bookworm-slim AS node
FROM python:3.10-slim-bookworm
ENV DEBIAN_FRONTEND=noninteractive PYTHONIOENCODING=UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      espeak espeak-data libespeak-dev ffmpeg fonts-dejavu-core fonts-noto-core \
      build-essential ca-certificates git tini \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/align \
    && /opt/align/bin/pip install --no-cache-dir numpy==1.26.4 setuptools==59.8.0 wheel \
    && AENEAS_WITH_CEW=False /opt/align/bin/pip install --no-cache-dir --no-build-isolation aeneas==1.7.3.0
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && npm i -g pnpm@12.16.1 && pnpm --version
RUN useradd -m -u 1001 app && mkdir -p /app /var/lib/reelforge/assets && chown -R app:app /app /var/lib/reelforge
USER app
WORKDIR /app
COPY --chown=app:app . .
ENV CI=true NODE_OPTIONS=--max-old-space-size=3072
RUN pnpm install --frozen-lockfile
ARG REELFORGE_API_ORIGIN=http://api:3001
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build REELFORGE_API_ORIGIN=$REELFORGE_API_ORIGIN pnpm build
ARG REELFORGE_GIT_SHA=unknown
ENV NODE_ENV=production ALIGNMENT_PYTHON_PATH=/opt/align/bin/python NODE_OPTIONS= REELFORGE_GIT_SHA=$REELFORGE_GIT_SHA
LABEL org.opencontainers.image.source=https://github.com/imTusharsingh/reelforge
ENTRYPOINT ["/usr/bin/tini","--"]
