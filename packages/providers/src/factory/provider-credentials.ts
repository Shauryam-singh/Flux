import type { ProviderName } from "../types/provider-name.js";

/**
 * Environment variables checked, in order, when a provider config does not
 * supply an explicit API key. Keys belong in `.env` (gitignored), never in
 * settings.json committed to a repository.
 */
export const PROVIDER_API_KEY_ENV: Partial<
  Record<ProviderName, readonly string[]>
> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  "azure-openai": ["AZURE_OPENAI_API_KEY"],
};

/** Providers that never require an API key (self-hosted / local). */
const LOCAL_PROVIDERS: readonly ProviderName[] = ["ollama"];

export function resolveProviderApiKey(
  name: ProviderName,
  explicitApiKey?: string,
): string {
  if (explicitApiKey) return explicitApiKey;

  const envNames = PROVIDER_API_KEY_ENV[name] ?? [];
  for (const envName of envNames) {
    const value = process.env[envName];
    if (value) return value;
  }

  return "";
}

/**
 * Cheap, synchronous credential check used to decide whether a routing target
 * can be constructed. Deliberately does not make a network request — model
 * routing happens on the hot path.
 */
export function hasProviderCredentials(
  name: ProviderName,
  explicitApiKey?: string,
): boolean {
  if (LOCAL_PROVIDERS.includes(name)) return true;
  return resolveProviderApiKey(name, explicitApiKey).length > 0;
}
