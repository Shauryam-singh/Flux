import { loadConfig, type AppConfig } from "@ai-agent/config";
import type { ProviderName } from "@ai-agent/providers";

export interface AppConfig2 {
  app: AppConfig;
  providerConfigs: Partial<
    Record<
      ProviderName,
      { apiKey?: string; baseUrl?: string; defaultModel?: string }
    >
  >;
}

export function loadAppConfig(): AppConfig2 {
  const app = loadConfig();

  const providerConfigs: Partial<
    Record<
      ProviderName,
      { apiKey?: string; baseUrl?: string; defaultModel?: string }
    >
  > = {
    ollama: {
      ...(app.providers.ollama.baseUrl && {
        baseUrl: app.providers.ollama.baseUrl,
      }),
      ...(app.providers.ollama.defaultModel && {
        defaultModel: app.providers.ollama.defaultModel,
      }),
    },
    openai: {
      ...(app.providers.openai.apiKey && {
        apiKey: app.providers.openai.apiKey,
      }),
      ...(app.providers.openai.baseUrl && {
        baseUrl: app.providers.openai.baseUrl,
      }),
      ...(app.providers.openai.defaultModel && {
        defaultModel: app.providers.openai.defaultModel,
      }),
    },
    anthropic: {
      ...(app.providers.anthropic.apiKey && {
        apiKey: app.providers.anthropic.apiKey,
      }),
      ...(app.providers.anthropic.baseUrl && {
        baseUrl: app.providers.anthropic.baseUrl,
      }),
      ...(app.providers.anthropic.defaultModel && {
        defaultModel: app.providers.anthropic.defaultModel,
      }),
    },
    gemini: {
      ...(app.providers.gemini.apiKey && {
        apiKey: app.providers.gemini.apiKey,
      }),
      ...(app.providers.gemini.baseUrl && {
        baseUrl: app.providers.gemini.baseUrl,
      }),
      ...(app.providers.gemini.defaultModel && {
        defaultModel: app.providers.gemini.defaultModel,
      }),
    },
    groq: {
      ...(app.providers.groq.apiKey && {
        apiKey: app.providers.groq.apiKey,
      }),
      ...(app.providers.groq.baseUrl && {
        baseUrl: app.providers.groq.baseUrl,
      }),
      ...(app.providers.groq.defaultModel && {
        defaultModel: app.providers.groq.defaultModel,
      }),
    },
  };

  return { app, providerConfigs };
}
