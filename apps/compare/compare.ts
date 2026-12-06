/**
 * Diffs the old app's goodreads.json against scrape-fx's, appending the
 * result to compare/compare.log at start and whenever either file changes.
 *
 * The `compare` service of infra/scrape/compose.yaml (#90), temporary: gone
 * at the switch to scrape-fx. `bun compare.ts <dir>`, where `<dir>` holds
 * `scrape/`, `scrape-fx/` and `compare/`; every 60 s it checks the write
 * time (mtime) of both files. Each app writes its file only after a passing
 * run, by a rename, so no half-written file is read. Plain Bun, no
 * dependencies; `diff` is the system's.
 */
import { appendFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** The old app first: it is on the left of the diff. */
export const APPS = ["scrape", "scrape-fx"] as const;
const FILE = "goodreads.json";
const INTERVAL_MS = 60_000;

/** `2026-12-05 07:25:02Z`: UTC, to the second. */
export function utc(date: Date): string {
  return date
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "Z");
}

/** Each app's `goodreads.json` mtime, `null` when missing. */
async function mtimes(dir: string): Promise<string> {
  const times = await Promise.all(
    APPS.map(async (app) => {
      try {
        return (await stat(join(dir, app, FILE))).mtimeMs;
      } catch {
        return null;
      }
    }),
  );
  return JSON.stringify(times);
}

/** One app's line: its file's write time, books, bytes and sha256, or `missing`. */
async function line(dir: string, app: string): Promise<string | undefined> {
  const path = join(dir, app, FILE);
  const name = app.padEnd(11);
  let written: Date;
  try {
    written = (await stat(path)).mtime;
  } catch {
    return undefined;
  }
  const bytes = await Bun.file(path).bytes();
  let books: string;
  try {
    const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
    books = `${Array.isArray(json) ? json.length : Object.keys(json ?? {}).length} books`;
  } catch {
    books = "not JSON";
  }
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return `${name}${utc(written)}  ${books}  ${bytes.length} bytes  sha256 ${sha.slice(0, 7)}`;
}

/** One entry: a header, a line per app, then `same` or the side-by-side diff. */
export async function entry(dir: string, now: Date): Promise<string> {
  const lines = [`--- ${utc(now)} ---`];
  const found = await Promise.all(APPS.map((app) => line(dir, app)));
  APPS.forEach((app, i) => lines.push(found[i] ?? `${app.padEnd(11)}missing`));
  if (found.some((l) => l === undefined)) return `${lines.join("\n")}\n`;
  const [left, right] = APPS.map((app) => join(app, FILE));
  const same = Bun.spawnSync(["cmp", "-s", left!, right!], { cwd: dir });
  if (same.exitCode === 0) return `${lines.join("\n")}\nsame\n`;
  const diff = Bun.spawnSync(
    [
      "diff",
      "--side-by-side",
      "--suppress-common-lines",
      "--width=160",
      left!,
      right!,
    ],
    { cwd: dir },
  );
  const out = diff.stdout.toString() + diff.stderr.toString();
  return `${lines.join("\n")}\n${out}${out.endsWith("\n") ? "" : "\n"}`;
}

/** Appends to `<dir>/compare/compare.log`: once at `start`, then on each change `check` sees. */
export function compareLog(dir: string, now: () => Date = () => new Date()) {
  const log = join(dir, "compare", "compare.log");
  let last: string | undefined;
  const append = async () => {
    last = await mtimes(dir);
    const text = await entry(dir, now());
    await mkdir(join(dir, "compare"), { recursive: true });
    await appendFile(log, text);
    console.log(text.split("\n").slice(0, 3).join("\n"));
  };
  return {
    log,
    start: append,
    /** Appends an entry when either file's mtime changed; says whether it did. */
    async check(): Promise<boolean> {
      if ((await mtimes(dir)) === last) return false;
      await append();
      return true;
    },
  };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) {
    console.error(
      "usage: bun compare.ts <dir with scrape/ scrape-fx/ compare/>",
    );
    process.exit(2);
  }
  const compare = compareLog(dir);
  await compare.start();
  for (;;) {
    await Bun.sleep(INTERVAL_MS);
    await compare.check();
  }
}
