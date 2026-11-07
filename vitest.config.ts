import { defineConfig } from "vitest/config";

export default defineConfig({ test: { globalSetup: ["tests/helpers/build.ts"], setupFiles: ["tests/helpers/isolate-home.ts"] } });
