import type { AppConfig } from "./interfaces/app-config.js";

export const DEFAULT_CONFIG: AppConfig = {
  router: {
    retryCount: 3,
    requestTimeoutMs: 30_000,
    fallbackEnabled: true,
    strategy: "balanced",
  },

  providers: {
    openai: {
      enabled: true,
    },

    anthropic: {
      enabled: true,
    },

    gemini: {
      enabled: true,
      baseUrl: "https://generativelanguage.googleapis.com",
      defaultModel: "gemini-3.5-flash",
    },

    groq: {
      enabled: true,
      baseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "openai/gpt-oss-120b",
    },

    ollama: {
      enabled: true,
      baseUrl: "http://localhost:11434",
    },
  },
};
