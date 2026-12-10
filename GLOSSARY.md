# Glossary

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
  never publishes. The scrape itself never touches git.
- **Mirror**: the copy of the published `goodreads.json` committed to this repo,
  refreshed from the S3 object on a schedule, outside the scrape. A backstop
  record, never relied on to be current; checked against the CUE schema only.
- **Restart**: one more pass of the whole run, after a pass fails on a WAF
  challenge or on too many retries; it reads back the pages this run already
  fetched. At most 100, 60 s apart.
- **Pause** (`scrape-fx`): after a WAF challenge or throttling, every request is
  held for a set time, or longer when Goodreads asks for a longer wait, then the
  run goes on with the pages not yet done, the challenged one included. It
  replaces the restart; pauses are bounded by the time left before the next
  scheduled run.
- **Hold-back** (`scrape-fx`): the time Goodreads asked every request to wait
  (`Retry-After` on a 429 or 503); no attempt starts before it, in or after a
  pause. Never resume early.
- **Rejected page** (`scrape-fx`): a 200 answer that is not a usable page
  (unknown, signed out, or a challenge), whose body is kept across runs for
  analysis.
- **Sign-in** (`scrape-fx`): a person signing in to Goodreads in a visible
  browser run outside any container; when the browser is closed, its session
  becomes the saved session only if it is signed in.
- **Saved session** (`scrape-fx`): a Goodreads session saved as a file by a
  sign-in, its only writer; every run, in a container or not, reads it and never
  changes it. The scraper never signs in.
- **Reference run**: one run of the old scraper with `--save-pages`, whose pages
  and `goodreads.json` the new scraper must reproduce offline.
