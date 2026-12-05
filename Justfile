# The scraper in Docker (infra/scrape/compose.yaml). Needs only docker and
# just on the host. Local, without Docker: the bun scripts in package.json.
# The container keeps its own browser profile and data, apart from local ones:
# infra/scrape/secrets/browser-profile/ and infra/scrape/data/, where each app
# writes only to its own data/<app>/. scrape-fx (the Effect rewrite, side by
# side, no upload) has its own copy of that profile,
# infra/scrape/secrets/browser-profile-fx/, and its data in
# infra/scrape/data/scrape-fx/; compare (temporary) diffs the two apps'
# goodreads.json into infra/scrape/data/compare/compare.log.

compose := "docker compose -f infra/scrape/compose.yaml"

# the host user's IDs: the container writes its profile and data as them
export USER_ID := `id -u`
export GROUP_ID := `id -g`

# List the recipes
default:
    @just --list --unsorted
    @echo "Local, without Docker: bun run login, bun run publish (bun run scrape --help)"

# Build the image and start the scrape on its schedule (bun run cron --publish)
docker-start: mounts
    {{ compose }} up -d --build scrape

# Follow the scrape's output (each run's full log: infra/scrape/data/scrape/logs/)
docker-logs:
    {{ compose }} logs -f scrape

# Stop the scrape (a running scrape stops at once)
docker-stop:
    {{ compose }} stop scrape

# Build scrape-fx's image and start it beside the scrape, an hour later (bun run cron, no upload); and compare
docker-fx-start: mounts
    #!/usr/bin/env bash
    set -euo pipefail
    [ -n "$(ls -A infra/scrape/secrets/browser-profile-fx 2>/dev/null)" ] || { echo "no profile copy: run just docker-fx-profile first" >&2; exit 1; }
    {{ compose }} up -d --build scrape-fx compare

# Copy the scrape container's signed-in profile for scrape-fx (its own, never shared); only while scrape-fx is stopped and scrape is between runs
docker-fx-profile: mounts
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$({{ compose }} ps -q --status running scrape-fx)" ]; then echo "scrape-fx is running: just docker-fx-stop first" >&2; exit 1; fi
    rm -rf infra/scrape/secrets/browser-profile-fx
    # Chromium's lock files name the container that holds them: not copied
    rsync -a --exclude 'Singleton*' infra/scrape/secrets/browser-profile/ infra/scrape/secrets/browser-profile-fx/
    echo "copied to infra/scrape/secrets/browser-profile-fx/"

# Follow scrape-fx's output (each run's full log: infra/scrape/data/scrape-fx/logs/)
docker-fx-logs:
    {{ compose }} logs -f scrape-fx

# Stop scrape-fx (a running scrape stops at once) and compare
docker-fx-stop:
    {{ compose }} stop scrape-fx compare

# Sign in, when runs fail as signed-out: a desktop at port 5800, until Enter
docker-login: mounts
    #!/usr/bin/env bash
    set -euo pipefail
    {{ compose }} --profile login up -d --build login
    # stopped and removed on Enter, Ctrl-C or any exit (as docker run --rm);
    # the profile stays on the host
    trap '{{ compose }} --profile login rm --stop --force login' EXIT
    echo "Open http://$(hostname):5800, run bun run login in its terminal, sign in, close the browser."
    echo "The session is saved in infra/scrape/secrets/browser-profile/."
    read -r -p "Press Enter when done, to stop the desktop. " _

# What the services mount: the secrets must exist (else Docker creates root-owned
# directories in their place); the container's own profile and data are created
# as the host user
[private]
mounts:
    #!/usr/bin/env bash
    set -euo pipefail
    for f in secrets/GOODREADS.env secrets/S3.env; do
      [ -f "$f" ] || { echo "missing $f (see secrets/README.md)" >&2; exit 1; }
    done
    mkdir -p infra/scrape/secrets/browser-profile infra/scrape/data/scrape infra/scrape/data/scrape-fx infra/scrape/data/compare

# Check the image pins (tag@sha256) in both Dockerfiles, and how to update
docker-pins:
    #!/usr/bin/env bash
    set -euo pipefail
    # Docker pulls by the sha256 and ignores the tag; the tag is the intent.
    # Each pin is checked against the sha256 its tag points to now.
    files=(apps/scrape/Dockerfile scrape-fx/Dockerfile)
    pins() { grep -oE '[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' "$1"; }
    # the two images share their pins
    if [ "$(pins "${files[0]}")" != "$(pins "${files[1]}")" ]; then
      echo "the pins differ: ${files[*]}" >&2
      diff <(pins "${files[0]}") <(pins "${files[1]}") >&2 || true
    fi
    while read -r pin; do
      tag="${pin%@*}"; pinned="${pin#*@}"
      current=$(docker buildx imagetools inspect "$tag" --format '{{{{json .Manifest.Digest}}' | tr -d '"')
      if [ "$current" = "$pinned" ]; then echo "same   $tag"; else echo "moved  $tag -> $tag@$current"; fi
    done < <(for f in "${files[@]}"; do pins "$f"; done | sort -u)
    echo
    echo "To update: in ${files[*]}, replace a moved pin with the one shown, then run again."
    echo "To change version: edit the tag (e.g. a newer debian-13-v4.x.y), run again, paste the sha256 shown."
