import { availableParallelism } from "node:os"
import { defineConfig } from "@playwright/test"

const { CI, E2E_DISPLAY, E2E_HEADED, E2E_OUT, E2E_WAYLAND, E2E_WORKERS } = process.env
// Every test drives a real Electron window with real key events. Each worker has its own X display
// (support/display.ts), so they cannot steal keyboard focus from each other. A display that comes
// from outside is only one, and there the suite runs serially. Up to four: each app decodes video
// in software and needs about three threads.
const sharedDisplay = [E2E_DISPLAY, E2E_HEADED, E2E_WAYLAND].some((value) => value !== undefined)
const defaultWorkers = sharedDisplay
  ? 1
  : Math.max(1, Math.min(4, Math.floor(availableParallelism() / 3)))
const outputDirectory = E2E_OUT ?? "test-results/e2e"

export default defineConfig({
  expect: { timeout: 15_000 },
  forbidOnly: CI !== undefined,
  fullyParallel: true,
  globalSetup: "./test/e2e/support/display.ts",
  outputDir: outputDirectory,
  reporter: [["list"], ["json", { outputFile: `${outputDirectory}/report.json` }]],
  retries: 0,
  testDir: "test/e2e",
  timeout: 120_000,
  use: {
    screenshot: "off",
    trace: "retain-on-failure",
  },
  workers: E2E_WORKERS === undefined ? defaultWorkers : Number(E2E_WORKERS),
})
