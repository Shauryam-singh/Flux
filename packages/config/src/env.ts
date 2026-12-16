import { existsSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Load the repository `.env` into `process.env` before any provider is built.
 *
 * The API starts in `apps/api` and the CLI in `apps/cli`, while the provider
 * keys live in the repository root `.env` — so trusting the cwd alone would
 * silently start the app without `GROQ_API_KEY` / `GEMINI_API_KEY` and every
 * cloud route would fall back to local Ollama. Search upwards instead.
 *
 * Rules:
 *  - the nearest `.env` wins (cwd first, then each parent directory);
 *  - variables already present in the environment are never overwritten, so
 *    overrides like `GROQ_BASE_URL=http://localhost:9999 pnpm dev` keep working;
 *  - no file found, an unreadable file, or Node < 22 (no
 *    `process.loadEnvFile`) are all silent no-ops.
 */
export function loadFluxEnv(maxDepth = 5): void {
  if (typeof process.loadEnvFile !== "function") return;

  let dir = process.cwd();
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const candidate = `${dir}/.env`;
    if (existsSync(candidate)) {
      try {
        process.loadEnvFile(candidate);
        return;
      } catch {
        // Unreadable or malformed — keep searching upwards.
      }
    }

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}
