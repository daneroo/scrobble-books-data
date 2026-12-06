import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compareLog } from "./compare.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "compare-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-05T07:25:02.123Z");

/** Writes `app`'s goodreads.json, written (mtime) at `at`. */
async function write(app: string, books: unknown[], at: string) {
  const path = join(dir, app, "goodreads.json");
  await Bun.write(path, JSON.stringify(books, null, 2));
  await utimes(path, new Date(at), new Date(at));
}

const books = [
  { id: "1", title: "Debt" },
  { id: "2", title: "Dune" },
];

const log = async () =>
  await Bun.file(join(dir, "compare", "compare.log")).text();

test("at start, one entry: each file's time, books, bytes and sha256; same when the bytes are", async () => {
  await write("scrape", books, "2026-12-05T06:28:51.900Z");
  await write("scrape-fx", books, "2026-12-05T07:24:36Z");
  await compareLog(dir, () => NOW).start();
  const bytes = JSON.stringify(books, null, 2).length;
  const sha = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(books, null, 2))
    .digest("hex")
    .slice(0, 7);
  expect(await log()).toBe(
    [
      "--- 2026-12-05 07:25:02Z ---",
      `scrape     2026-12-05 06:28:51Z  2 books  ${bytes} bytes  sha256 ${sha}`,
      `scrape-fx  2026-12-05 07:24:36Z  2 books  ${bytes} bytes  sha256 ${sha}`,
      "same",
      "",
    ].join("\n"),
  );
});

test("different bytes: the side-by-side diff, the old app on the left, only the lines that differ", async () => {
  await write("scrape", books, "2026-12-05T06:28:51Z");
  await write(
    "scrape-fx",
    [books[0], { id: "2", title: "Dune Messiah" }],
    "2026-12-05T07:24:36Z",
  );
  await compareLog(dir, () => NOW).start();
  const [header, old, next, ...diff] = (await log()).trimEnd().split("\n");
  expect(header).toBe("--- 2026-12-05 07:25:02Z ---");
  expect(old).toStartWith("scrape     2026-12-05 06:28:51Z  2 books  ");
  expect(next).toStartWith("scrape-fx  2026-12-05 07:24:36Z  2 books  ");
  expect(diff).toHaveLength(1);
  expect(diff[0]).toMatch(/"title": "Dune"\s+\|\s+"title": "Dune Messiah"/);
});

test("a missing file is said missing, with no diff", async () => {
  await write("scrape", books, "2026-12-05T06:28:51Z");
  await compareLog(dir, () => NOW).start();
  const lines = (await log()).trimEnd().split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toStartWith("scrape     2026-12-05 06:28:51Z  2 books");
  expect(lines[2]).toBe("scrape-fx  missing");
});

test("a new entry only when either file's write time changes", async () => {
  await write("scrape", books, "2026-12-05T06:28:51Z");
  await write("scrape-fx", books, "2026-12-05T07:24:36Z");
  const compare = compareLog(dir, () => NOW);
  await compare.start();
  const entries = async () =>
    (await log()).split("\n").filter((l) => l.startsWith("--- ")).length;
  expect(await compare.check()).toBe(false);
  expect(await entries()).toBe(1);

  await write("scrape-fx", books, "2026-12-05T09:24:36Z");
  expect(await compare.check()).toBe(true);
  expect(await entries()).toBe(2);
  expect(await compare.check()).toBe(false);

  await write("scrape", [books[0]], "2026-12-05T10:28:51Z");
  expect(await compare.check()).toBe(true);
  expect(await entries()).toBe(3);
  expect(await log()).toContain("scrape     2026-12-05 10:28:51Z  1 books");

  await rm(join(dir, "scrape", "goodreads.json"));
  expect(await compare.check()).toBe(true);
  const last = (await log()).trimEnd().split("\n").slice(-3);
  expect(last[0]).toBe("--- 2026-12-05 07:25:02Z ---");
  expect(last[1]).toBe("scrape     missing");
  expect(last[2]).toStartWith("scrape-fx  2026-12-05 09:24:36Z  2 books");
});
