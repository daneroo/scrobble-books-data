# Glossary

## Scraper

- **Run**: one pass, started by the schedule or by hand, one at a time: from the
  settings to a published `goodreads.json` and the records of how it went.
- **Scrape**: the part of a run that reads Goodreads' pages, despite sign-in,
  rate limits, WAF challenges, throttling and timeouts, and makes
  `goodreads.json` from them.
- **Run record**: how one run went (its attempts, timeouts, retries, pauses and
  how it ended), one block in `runs.log`.
- **Change capture**: what changed in the published `goodreads.json`, entry by
  entry, from one run to the next, one block per run in `changes.log`.
- **Rate limit**: our cap on requests started per second (`--rate`). Ours, not
  Goodreads'.
- **WAF challenge**: Goodreads' AWS Web Application Firewall answering a page
  request with status 202 and a JavaScript challenge page instead of the page.
  Cleared by a fresh `aws-waf-token` cookie (a browser load of a Goodreads
  page). Trigger unknown: assumed per source IP, perhaps with rate; unproven.
- **Attempt**: one try of one request. A request has at most 6; a timeout, a 429
  or a 5xx is retried, a 202 is not.
- **Publish**: making a passing run's `goodreads.json` public by uploading it to
  one public S3 object, after every passing run, changed or not. A failed run
  never publishes. A run never touches git.
- **Mirror**: the copy of the published `goodreads.json` committed to this repo,
  refreshed from the S3 object on a schedule, outside any run. A backstop
  record, never relied on to be current; checked against the CUE schema only.
- **Pause**: after a WAF challenge or throttling, every request is held for a
  set time, or longer when Goodreads asks for a longer wait, then the run goes
  on with the pages not yet done, the challenged one included. Pauses are
  bounded by the time left before the next scheduled run.
- **Hold-back**: the time Goodreads asked every request to wait (`Retry-After`
  on a 429 or 503); no attempt starts before it, in or after a pause. Never
  resume early.
- **Rejected page**: a 200 answer that is not a usable page (unknown, signed
  out, or a challenge), whose body is kept across runs for analysis.
- **Sign-in**: a person signing in to Goodreads in a visible browser run outside
  any container; when the browser is closed, its session becomes the saved
  session only if it is signed in.
- **Saved session**: a Goodreads session saved as a file by a sign-in, its only
  writer; every run, in a container or not, reads it and never changes it. The
  scraper never signs in.
- **Scrape recording**: every page of one scrape of Goodreads, saved with the
  `goodreads.json` made from them; replaying it offline must give an identical
  `goodreads.json`.

## Tickets and T3 Code

- **Spec** — the parent GitHub issue describing a feature to deliver through a
  set of tickets.
- **Ticket** — a child GitHub issue with its own acceptance criteria.
- **Thread** — a T3 Code conversation. Use “thread” here to keep “session” for
  Goodreads sign-in.
- **T3 run** — one turn in a thread. A thread can span several T3 runs. “Run” on
  its own means a scraper run.
- **Coordinator** — the thread where the owner starts a spec. It assigns tickets
  one at a time, checks the results and reports back to the owner.
- **Implementer** — a separate top-level thread that works on one ticket. The
  coordinator reads its final reply for the result or a question.
- **Invoker** — the person or thread that requested the work. The owner invokes
  the coordinator. The coordinator invokes each implementer.

See [`/t3-implement-spec`](.agents/skills/t3-implement-spec/SKILL.md) for thread
titles and handoffs.
