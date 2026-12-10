// Copied from old-scraper:apps/scrape/src/report.ts (the types, the warning lines) and
// old-scraper:apps/scrape/src/run.ts (the checks): the two warnings of spec #81, works
// listed twice and "date added" unlike the "Shelved" day; only the import
// paths and the formatting changed.
import type { Item } from "./goodreads.ts"
import { dayStart, shelvedDates } from "./timeline.ts"

/** A work on the list more than once: one `id` per edition, in list order. */
export interface RepeatedWork {
  workId: string
  ids: Array<string>
}

/**
 * A `userAddedAt` whose day is not its timeline's one "Shelved" row's day,
 * or a timeline without exactly one such row: none on 2026-11-21 (1458
 * agreed).
 */
export interface ShelvedDayMismatch {
  id: string
  userAddedAt: string
  /** The dates of the entry's own "Shelved" rows, as shown. */
  shelvedDates: Array<string>
}

/** The data oddities of a passing run: no failure, a warning each. */
export interface Warnings {
  /**
   * Each work on the list more than once, in list order: a warning,
   * counted on screen; the list itself is kept here, as data.
   */
  repeatedWorks: Array<RepeatedWork>
  /**
   * Each `userAddedAt` off its "Shelved" row's day, in list order: a
   * warning, counted on screen; the list itself is kept here, as data.
   */
  shelvedDayMismatches: Array<ShelvedDayMismatch>
}

/** Both warnings' cases in `items`. */
export function warningsOf(items: ReadonlyArray<Item>): Warnings {
  return {
    repeatedWorks: repeatedWorks(items),
    shelvedDayMismatches: shelvedDayMismatches(items)
  }
}

/** Each work with more than one entry, in list order, with their `id`s. */
function repeatedWorks(items: ReadonlyArray<Item>): Array<RepeatedWork> {
  const byWork = Map.groupBy(items, (item) => item.workId)
  return [...byWork]
    .filter(([, editions]) => editions.length > 1)
    .map(([workId, editions]) => ({
      workId,
      ids: editions.map((item) => item.id)
    }))
}

/**
 * Each entry whose `userAddedAt` is not the day of its timeline's one
 * "Shelved" row (its own edition's), in list order; also one with no such
 * row, or more than one.
 */
function shelvedDayMismatches(items: ReadonlyArray<Item>): Array<ShelvedDayMismatch> {
  return items.flatMap(({ id, userAddedAt, timeline }) => {
    const dates = shelvedDates(timeline)
    const agrees = dates.length === 1 && dayStart(dates[0]!) === userAddedAt
    return agrees ? [] : [{ id, userAddedAt, shelvedDates: dates }]
  })
}

/** Each warning's one line, with its count only; none when its count is 0. */
export function warningLines(warnings: Warnings): Array<string> {
  return [
    // kept as they are, never merged: the owner decides on Goodreads
    ...countLine(
      warnings.repeatedWorks.length,
      "WARN: 1 work has more than one entry",
      (n) => `WARN: ${n} works have more than one entry`
    ),
    ...countLine(
      warnings.shelvedDayMismatches.length,
      "WARN: 1 book has a userAddedAt off its \"Shelved\" row's day",
      (n) => `WARN: ${n} books have a userAddedAt off their "Shelved" row's day`
    )
  ]
}

/** A warning's one line, with its count only; none when the count is 0. */
function countLine(
  count: number,
  one: string,
  many: (count: number) => string
): Array<string> {
  if (count === 0) return []
  return [count === 1 ? one : many(count)]
}
