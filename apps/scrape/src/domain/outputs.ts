// Copied from old-scraper:apps/scrape/src/outputs.ts: the writer (`serialize`) and what
// a CUE failure reports, as pure functions; writing the file and running CUE
// are ../outputs.ts, in Effect.
import type { Goodreads } from "./goodreads.ts"

/** Deterministic (S8): 2-space JSON, as the published files have always been. */
export function serialize(value: Goodreads): string {
  return JSON.stringify(value, null, 2)
}

/** A failed `cue vet`'s detail: its first 10 lines of stderr, and how many more. */
export function cueFailureDetail(stderr: string): string {
  const lines = stderr.trim().split("\n")
  return (
    lines.slice(0, 10).join("\n")
    + (lines.length > 10 ? `\n… ${lines.length - 10} more lines` : "")
  )
}
