# The image of infra/scrape/compose.yaml's scrape service: `scraper cron
# --publish` in apps/scrape/ (secrets/ mounted read-only, the saved session in
# its session/).
# Build context: the repo root; only what Dockerfile.dockerignore (beside this
# file) allows is sent. Secrets, the saved session and data/scrape/ are
# mounted at run time, never copied in. The layout is the repo's, so the paths
# in src/ (secrets/, data/scrape/, cue/ at the root) hold: /app is the root.

# bun's own Debian image, the version of the root package.json's
# packageManager. Pinned as tag@sha256: the tag is the intent, Docker uses the
# sha256. Check them with `just docker-pins`.
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e

# cue: a run checks goodreads.json with `cue vet` before writing it; the
# version unit.yml uses
COPY --from=cuelang/cue:0.17.1@sha256:520f883dcc92642389b3b75e8befe4e5a233a1aa903a8c846c4a3b338b202635 /usr/bin/cue /usr/local/bin/cue

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# The root workspace: its package.json and the one lockfile, with the app's
# package.json
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/scrape/package.json apps/scrape/
# bun run setup (the root's): bun install (the workspace's, without the root's
# dev toolchain), then the pinned Playwright's Chromium, with its system
# libraries (apt); never `bunx playwright`
RUN bun run setup --frozen-lockfile --production && \
    chmod -R a+rX /ms-playwright && \
    rm -rf /var/lib/apt/lists/*
COPY cue/check-goodreads.cue /app/cue/
# the app's folder, where compose's entrypoint runs src/main.ts
WORKDIR /app/apps/scrape
COPY apps/scrape/src src
# the mount points; the run, as the host user, writes only in the mounts
RUN mkdir -p /app/secrets /app/data/scrape
