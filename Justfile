# The scraper in Docker (infra/scrape/compose.yaml): one service, scrape-fx.
# Needs only docker and just on the host; local, without Docker: the bun
# scripts in package.json. Its data, apart from the local one:
# infra/scrape/data/scrape-fx/; it reads the local saved session,
# secrets/scrape-fx/, read-only.

compose := "docker compose -f infra/scrape/compose.yaml"

# the host user's IDs: the container writes its data as them
export USER_ID := `id -u`
export GROUP_ID := `id -g`

# List the recipes
default:
    @just --list --unsorted
    @echo "Local, without Docker: bun run publish (bun run scrape --help); sign in with bun run login, outside any container"

# Build the image and start the service: scrape-fx
docker-start: mounts
    #!/usr/bin/env bash
    set -euo pipefail
    # the saved session folder, mounted read-only (else Docker creates it
    # root-owned); a missing auth.json in it fails the runs as signed out
    [ -d secrets/scrape-fx ] || { echo "missing secrets/scrape-fx/: run bun run login" >&2; exit 1; }
    {{ compose }} up -d --build

# Follow the service's output (each run's full log: infra/scrape/data/scrape-fx/logs/)
docker-logs:
    {{ compose }} logs -f

# Stop the service (a running scrape stops at once)
docker-stop:
    {{ compose }} stop

# What the service mounts: the secrets must exist (else Docker creates root-owned
# directories in their place); its data folder is created as the host user
[private]
mounts:
    #!/usr/bin/env bash
    set -euo pipefail
    for f in secrets/GOODREADS.env secrets/S3.env; do
      [ -f "$f" ] || { echo "missing $f (see secrets/README.md)" >&2; exit 1; }
    done
    mkdir -p infra/scrape/data/scrape-fx

# Check the image pins (tag@sha256) in the Dockerfile, and how to update
docker-pins:
    #!/usr/bin/env bash
    set -euo pipefail
    # Docker pulls by the sha256 and ignores the tag; the tag is the intent.
    # Each pin is checked against the sha256 its tag points to now.
    file=apps/scrape-fx/Dockerfile
    while read -r pin; do
      tag="${pin%@*}"; pinned="${pin#*@}"
      current=$(docker buildx imagetools inspect "$tag" --format '{{{{json .Manifest.Digest}}' | tr -d '"')
      if [ "$current" = "$pinned" ]; then echo "same   $tag"; else echo "moved  $tag -> $tag@$current"; fi
    done < <(grep -oE '[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' "$file" | sort -u)
    echo
    echo "To update: in $file, replace a moved pin with the one shown, then run again."
    echo "To change version: edit the tag (e.g. a newer debian-13-v4.x.y), run again, paste the sha256 shown."
