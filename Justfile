# Production only: the scraper in Docker (infra/scrape/compose.yaml), one
# service, scrape, and the sign-in it needs. The Docker recipes need only
# docker and just on the host; login also needs bun on the host. Every other
# command is a bun script in the root package.json. The service's data:
# infra/scrape/data/; it reads secrets/ (the saved session in secrets/session/)
# read-only.

compose := "docker compose -f infra/scrape/compose.yaml"

# the host user's IDs: the container writes its data as them
export USER_ID := `id -u`
export GROUP_ID := `id -g`

# List the recipes
default:
    @just --list --unsorted
    @echo "Without Docker: bun run scraper run --publish (bun run scraper --help)"

# Build the image and start the service: scrape
docker-start: mounts
    {{ compose }} up -d --build

# Follow the service's output (each run's full log: infra/scrape/data/logs/)
docker-logs:
    {{ compose }} logs -f

# Stop the service (a run going stops: STOPPED in runs.log)
docker-stop:
    {{ compose }} stop

# Sign in by hand on the host, outside any container: secrets/session/auth.json
login *args:
    bun --cwd apps/scrape src/main.ts login {{ args }}

# What the service mounts: secrets/ (read-only) must hold the two env files
# and the saved session folder (a missing auth.json in it fails the runs as
# signed out); its data folder is created as the host user (else Docker
# creates it root-owned)
[private]
mounts:
    #!/usr/bin/env bash
    set -euo pipefail
    for f in secrets/GOODREADS.env secrets/S3.env; do
      [ -f "$f" ] || { echo "missing $f (see secrets/README.md)" >&2; exit 1; }
    done
    [ -d secrets/session ] || { echo "missing secrets/session/: run just login" >&2; exit 1; }
    mkdir -p infra/scrape/data

# Check the image pins (tag@sha256) in the Dockerfile, and how to update
docker-pins:
    #!/usr/bin/env bash
    set -euo pipefail
    # Docker pulls by the sha256 and ignores the tag; the tag is the intent.
    # Each pin is checked against the sha256 its tag points to now.
    file=apps/scrape/Dockerfile
    while read -r pin; do
      tag="${pin%@*}"; pinned="${pin#*@}"
      current=$(docker buildx imagetools inspect "$tag" --format '{{{{json .Manifest.Digest}}' | tr -d '"')
      if [ "$current" = "$pinned" ]; then echo "same   $tag"; else echo "moved  $tag -> $tag@$current"; fi
    done < <(grep -oE '[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' "$file" | sort -u)
    echo
    echo "To update: in $file, replace a moved pin with the one shown, then run again."
    echo "To change version: edit the tag (e.g. oven/bun:1.x.y-debian, with packageManager), run again, paste the sha256 shown."
