# Auth as storage state: a read-only saved session, signed in outside any container

The scraper's Goodreads session is one file, `secrets/session/auth.json`
(Playwright storage state), written only by a person signing in with
`bun run login` in a visible browser outside any container, and read, never
written, by every run, locally and in Docker. It replaced three Chromium browser
profiles, each tied to one OS by its cookie encryption and signed in on its own,
one of them a manual copy that went stale (roadmap D2 and D3, decided in #98,
2026-12-09).

## Considered Options

- **Sign-in in a container** (the old app's way): a GUI desktop service
  (`login`) on a GUI base image, only so a person could sign in inside Docker.
  Rejected: the saved session moves between machines (checked 2026-12-09, Mac to
  Linux and back, then every scheduled Docker run passing on it since #102), so
  the desktop, its base image and its workarounds bought nothing. They were
  deleted in P3 (#109, #110).
- **Write-back:** each run saves its refreshed cookies to `auth.json`. It might
  make a session last longer, but gives the file two writers, a person signing
  in and every run. Rejected: `login` stays the only writer, and the session
  folder is mounted read-only.

## Consequences

- The scraper never signs in; a person does, only when the saved session is
  signed out (`login` checks first). Sign-ins are rate-sensitive: about 6 an
  hour once triggered device verification.
- When the session expires, runs fail as signed out until someone runs
  `bun run login`. How long a session lasts was not measured on purpose; only
  sessions expiring in practice reopen write-back.
- Docker mounts the folder, not the file, so a new sign-in, renamed over
  `auth.json`, reaches the next scheduled run without a restart.
- A sign-in that isn't signed in never replaces a working `auth.json`: it is
  kept as a dated failed file.
