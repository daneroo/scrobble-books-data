// The Oxc extension's linter (`oxc.path.oxlint` in settings.json): runs
// `effect-tsgo oxlint`, as `bun run lint:ts` does, with the extension's
// arguments (`--lsp`). The stock oxlint can't read .oxlintrc.json: it doesn't
// know the `effecttsgo` plugin. The extension runs a `.mjs` path with Node.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const effectTsgo = fileURLToPath(new URL("../node_modules/.bin/effect-tsgo", import.meta.url))
const child = spawn(process.execPath, [effectTsgo, "oxlint", ...process.argv.slice(2)], { stdio: "inherit" })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal))
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
