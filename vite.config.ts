import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    ignorePatterns: ["**/dist/**", "**/node_modules/**", ".cache/**", ".pnpm-store/**"],
    plugins: ["typescript", "react", "oxc"],
    categories: { correctness: "error", suspicious: "error" },
    options: { reportUnusedDisableDirectives: "error" },
    rules: {
      "react/react-in-jsx-scope": "off", // React's automatic JSX runtime needs no React binding.
      "oxc/no-accumulating-spread": "error",
    },
  },
  fmt: {
    ignorePatterns: [
      "**/dist/**",
      "**/node_modules/**",
      ".cache/**",
      ".pnpm-store/**",
      "pnpm-lock.yaml",
      ".agents/**",
      ".claude/**",
      ".cursor/**",
      ".recall/**",
      ".superpowers/**",
      ".e2e/**",
      "apps/gpui/core/tests/*.json", // Generated; formatting would double their size.
    ],
  },
});
