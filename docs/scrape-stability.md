# Scrape stability vs speed (preliminary)

A first look, 2026-11-03, at how concurrency (`-c`) and our rate limit
(`--rate`) affect how predictably a full scrape ends successfully. To be updated
when the scraper can do more (e.g. retry in place), if needed.

Terms (rate limit, WAF challenge, attempts): see [GLOSSARY.md](../GLOSSARY.md).

## Method

Run with an earlier scraper, which had `--cached` (fetch only missing pages).
For each `-c C --rate R`: attempt 1 is a full publish (15 list, 1451 review,
1451 book pages, saved session); after a failure, a wait of 60 s, then a rerun
with `--cached`.

## Results

Legend:

- `c`, `rate`: `-c`, `--rate`; `Time`: whole experiment
- List, Review, Book: `rate · r1/r2/r3/r4/r5`, the rate per second (fetched
  pages only) and the pages that needed 1, 2, 3, 4, 5 retries

| c  | rate | Time    | #WAF | List             | Review            | Book             |
| -- | ---- | ------- | ---- | ---------------- | ----------------- | ---------------- |
| 1  | 0.5  | 1:49:36 | 3    | 0.22 · 0/0/0/0/0 | 0.45 · 17/0/0/0/0 | 0.49 · 0/0/0/0/0 |
| 2  | 1.5  | 0:37:27 | 1    | 0.44 · 0/0/0/0/0 | 1.39 · 24/1/0/0/0 | 1.4 · 0/0/0/0/0  |
| 3  | 2.2  | 0:25:42 | 1    | 0.60 · 0/0/0/0/0 | 2.08 · 20/0/0/0/0 | 1.95 · 0/0/0/0/0 |
| 3  | 2.2  | 0:26:41 | 2    | 0.61 · 0/0/0/0/0 | 2.07 · 22/0/0/0/0 | ~2.0 · 0/0/0/0/0 |
| 3  | 2.2  | 0:23:37 | 0    | 0.61 · 0/0/0/0/0 | 2.12 · 17/0/0/0/0 | 2.08 · 1/0/0/0/0 |
| 3  | 2.2  | 0:27:45 | 3    | 0.67 · 0/0/0/0/0 | 1.99 · 29/1/0/0/0 | ~2.0 · 0/0/0/0/0 |
| 3  | 2.2  | 0:24:34 | 0    | 0.63 · 0/0/0/0/0 | 2.03 · 26/1/0/0/0 | 2.00 · 0/0/0/0/0 |
| 4  | 3.0  | 0:19:30 | 1    | 0.79 · 0/0/0/0/0 | 2.86 · 17/0/0/0/0 | 2.6 · 1/0/0/0/0  |
| 6  | 4.5  | 0:13:19 | 1    | 0.38 · 1/0/0/0/0 | 4.23 · 13/1/0/0/0 | 4.26 · 1/0/0/0/0 |
| 10 | 7.5  | 0:07:10 | 0    | 1.42 · 0/0/0/0/0 | 6.93 · 25/0/0/0/0 | 7.27 · 0/0/0/0/0 |

Latency of fetched pages (ms), ~the same at every setting:

| Pages  | p50    | p95    | Slowest |
| ------ | ------ | ------ | ------- |
| list   | ~4,500 | ~5,500 | —       |
| review | ~610   | ~900   | ~2,500  |
| book   | ~1,330 | ~1,700 | ~6,600  |

## Observations

- At `-c 3 --rate 2.2`, 5 runs all passed, in 23–28 min, with 0–3 WAF failures
  each: the `--cached` restarts make the time predictable.
- After a WAF challenge, each `--cached` restart at `-c 3` got the next WAF
  challenge 5:02–5:03 later (5 of 5): the login plus AWS WAF's default 300 s
  challenge immunity for a fresh `aws-waf-token`. At `-c 1`, restarts lasted
  12–20 min. Suggests: once flagged, each fresh token buys 5 min; renewing it
  before then might avoid restarts. Untested.
- Only book pages got a WAF challenge (status 202); list and review pages never.
- Every retry was "no response in 15s", almost all on review pages: ~1.3% of
  review requests never answer, then succeed on retry. Answers are fast (slowest
  ~2.5 s), so the 15 s timeout is the real tail.
- Latency is flat from 0.5 to 7.5 requests/s (book p50 was even lower at
  `-c 10`): our load doesn't slow Goodreads.
- Book pages per attempt vary widely at one setting (199–589 at `-c 1`, from
  earlier runs too) and don't shrink steadily with rate (197 and 1253+ at
  `-c 4`; no WAF challenge at all in one full `-c 10` run at ~7 requests/s). The
  trigger looks stochastic; more samples per setting are needed.
- Each `--cached` restart after a 60 s pause got through; its login renews the
  `aws-waf-token`. Whether the wait or the renewal clears the WAF challenge is
  untested.
- The effective rate is the lower of `--rate` and `-c` ÷ page time: list pages
  are always held by `-c`; review and book pages by `--rate` at the settings
  above, chosen at the book ceiling (`-c` ÷ 1.33 s).

## Hourly to every 2 hours

Production ran hourly from 2026-12-10. WAF challenges rose sharply at about
22:00Z on 2026-12-14, cause unknown. To test whether our volume (~3,000 requests
per run) matters, production goes back to every 2 hours. The change starts where
the runs in `runs.log` become 2 hours apart.

Hourly baseline, per run, from `runs.log` (UTC days, the 27th to 22:04Z):

| Days      | Runs | Failed | WAF avg / median | Minutes avg / median | Paused avg |
| --------- | ---- | ------ | ---------------- | -------------------- | ---------- |
| Dec 11–13 | 72   | 4      | 0.8 / 1          | 20.6 / 20.6          | 1.1 min    |
| Dec 15–23 | 216  | 25     | 8.8 / 6          | 35.7 / 33.1          | 13.4 min   |
| Dec 24–27 | 95   | 1      | 6.1 / 5          | 33.8 / 32.1          | 9.4 min    |

Compare with Dec 24–27, not the worst days: challenges were already easing. Use
WAF challenges and minutes per run; failures are too rare to judge in a few
days.

## Next

- Faster runs by fetching less: an incremental run (list pages, then only the
  books that moved up the "last updated" order) for frequent runs, with a
  periodic full run. Unproven: which actions move a book up must be checked
  first.
