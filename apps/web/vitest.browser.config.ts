import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

// Rendered component tests in a real Chromium. Kept out of `pnpm check`: CI installs the browser.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // Find every dependency before the first test: one found mid-run reloads the page and fails it.
  optimizeDeps: { entries: ["src/**/*.browser.test.tsx"] },
  test: {
    include: ["src/**/*.browser.test.tsx"],
    browser: {
      enabled: true,
      provider: playwright(
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } }
          : undefined,
      ),
      headless: true,
      instances: [{ browser: "chromium" }],
    },
  },
});
