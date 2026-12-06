import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // data/ is gitignored scratch; prettier and markdownlint already skip
    // gitignored paths, ESLint does not. Vendored skills aren't ours to lint.
    // apps/scrape-fx/ is an independent project with its own lint (oxlint).
    ignores: [
      "node_modules/",
      "data/",
      ".agents/",
      ".claude/skills/",
      "apps/scrape-fx/",
    ],
  },
);
