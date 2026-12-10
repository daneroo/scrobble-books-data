# The image of infra/scrape/compose.yaml's scrape-fx service: `bun run cron
# --publish` in apps/scrape-fx/ (secrets/S3.env and the saved session folder
# secrets/scrape-fx/ mounted read-only).
# Build context: the repo root; only what Dockerfile.dockerignore (beside this
# file) allows is sent. Secrets, the saved session and data/scrape-fx/ are
# mounted at run time, never copied in. The layout is the repo's, so the paths
# in src/ (secrets/, data/scrape-fx/, cue/ at the root) hold: /app is the root.

# The same base and pins as apps/scrape/Dockerfile (its desktop is unused
# here; the shared layers are stored once). Pinned as tag@sha256: the tag is
# the intent, Docker uses the sha256. Check them with `just docker-pins`.
FROM jlesage/baseimage-gui:debian-13-v4.14.0@sha256:887c603e603eb14f9dc18a0d8076b465a38504da0b57317c1fb402f3bc7ebd05

# bun: the version of apps/scrape-fx/package.json's packageManager
COPY --from=oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e /usr/local/bin/bun /usr/local/bin/bun
# cue: a run checks goodreads.json with `cue vet` before writing it; the
# version unit-fx.yml uses
COPY --from=cuelang/cue:0.17.1@sha256:520f883dcc92642389b3b75e8befe4e5a233a1aa903a8c846c4a3b338b202635 /usr/bin/cue /usr/local/bin/cue

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app/apps/scrape-fx
COPY apps/scrape-fx/package.json apps/scrape-fx/bun.lock ./
# bun run setup: bun install, then the pinned Playwright's Chromium, with its
# system libraries (apt), as the old image; never `bunx playwright`. The
# base's /var/log is a link to /config/log, which fontconfig's install needs
# (the old image makes it too)
RUN mkdir -p /config/log && \
    bun run setup --frozen-lockfile --production && \
    chmod -R a+rX /ms-playwright && \
    rm -rf /var/lib/apt/lists/*
COPY cue/check-goodreads.cue /app/cue/
COPY apps/scrape-fx/src src
# the mount points; the run, as the host user, writes only in the mounts
RUN mkdir -p /app/secrets /app/data/scrape-fx
