import { AxiosHttpClient } from "../http/axios-http-client.js";

import type { Provider } from "../interfaces/provider.js";
import type { ProviderFactory } from "../interfaces/provider-factory.js";
import { AnthropicProvider } from "../providers/anthropic/anthropic-provider.js";
import {
  GeminiProvider,
  type GeminiProviderConfig,
} from "../providers/gemini/gemini-provider.js";
import {
  GroqProvider,
  type GroqProviderConfig,
} from "../providers/groq/groq-provider.js";
import { OllamaProvider } from "../providers/ollama/ollama-provider.js";
import type { OllamaProviderConfig } from "../providers/ollama/ollama-types.js";
import { OpenAIProvider } from "../providers/openai/openai-provider.js";
import { OpenRouterProvider } from "../providers/openrouter/openrouter-provider.js";
import { ModelRouter } from "../routing/model-router.js";
import {
  createDefaultModelRouting,
  type ProviderRouting,
} from "../routing/routing-types.js";
import type { ProviderName } from "../types/provider-name.js";
import {
  hasProviderCredentials,
  resolveProviderApiKey,
} from "./provider-credentials.js";

export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  /** Model used when a request asks for "default" or a routing target omits
   *  an explicit model. */
  defaultModel?: string;
  // Ollama-specific config
  num_ctx?: number;
  num_gpu?: number;
  num_thread?: number;
  keep_alive?: string;
}

export interface CreateRouterOptions {
  /** Provider used for local, private, and offline work. */
  readonly localProvider?: ProviderName;
  /** Ollama model that serves private/offline tasks. */
  readonly localModel?: string;
  /** Provider that answers when every routing target is unavailable. */
  readonly fallbackProvider?: ProviderName;
  readonly fallbackModel?: string;
  /** Override the default task table entirely. */
  readonly routing?: ProviderRouting;
}

const ROUTER_CANDIDATES: readonly ProviderName[] = [
  "ollama",
  "groq",
  "gemini",
  "openrouter",
  "openai",
  "anthropic",
];

const DEFAULT_LOCAL_MODEL = "qwen2.5:0.5b";

export class DefaultProviderFactory implements ProviderFactory {
  private readonly http = new AxiosHttpClient();
  private readonly config: Partial<Record<ProviderName, ProviderConfig>>;

  public constructor(config?: Partial<Record<ProviderName, ProviderConfig>>) {
    this.config = config ?? {};
  }

  /**
   * Build a router over every provider that has credentials. Local Ollama is
   * always eligible; cloud providers are skipped when their key is missing.
   */
  public createRouter(options: CreateRouterOptions = {}): Provider {
    const candidates = new Set<ProviderName>([
      ...(Object.keys(this.config) as ProviderName[]),
      ...ROUTER_CANDIDATES,
    ]);

    const providers = new Map<ProviderName, Provider>();
    for (const name of candidates) {
      if (name === "router") continue;
      if (!hasProviderCredentials(name, this.config[name]?.apiKey)) continue;
      try {
        providers.set(name, this.create(name));
      } catch {
        // Skip providers that cannot be constructed from the current config.
      }
    }

    if (providers.size === 0) {
      throw new Error(
        "No usable providers. Set an API key (GROQ_API_KEY / GEMINI_API_KEY) or start Ollama.",
      );
    }

    const fallbackProvider =
      options.fallbackProvider && providers.has(options.fallbackProvider)
        ? options.fallbackProvider
        : providers.has("ollama")
          ? "ollama"
          : firstProvider(providers);

    const fallbackModel =
      options.fallbackModel && options.fallbackModel !== "default"
        ? options.fallbackModel
        : (this.config[fallbackProvider]?.defaultModel ??
          (fallbackProvider === "ollama" ? DEFAULT_LOCAL_MODEL : "default"));

    const localModel =
      options.localModel ??
      this.config.ollama?.defaultModel ??
      DEFAULT_LOCAL_MODEL;

    const routing =
      options.routing ??
      createDefaultModelRouting({
        localProvider: options.localProvider ?? "ollama",
        localModel,
        fallbackProvider,
        fallbackModel,
      });

    return new ModelRouter(providers, routing, {
      provider: fallbackProvider,
      model: fallbackModel,
    });
  }

  public create(name: ProviderName): Provider {
    const providerConfig = this.config[name] ?? {};

    switch (name.toLowerCase()) {
      case "ollama": {
        const ollamaConfig: OllamaProviderConfig = {
          baseUrl: providerConfig.baseUrl ?? "http://localhost:11434",
          ...(providerConfig.defaultModel !== undefined && {
            defaultModel: providerConfig.defaultModel,
          }),
          ...(providerConfig.num_ctx !== undefined && {
            num_ctx: providerConfig.num_ctx,
          }),
          ...(providerConfig.num_gpu !== undefined && {
            num_gpu: providerConfig.num_gpu,
          }),
          ...(providerConfig.num_thread !== undefined && {
            num_thread: providerConfig.num_thread,
          }),
          ...(providerConfig.keep_alive !== undefined && {
            keep_alive: providerConfig.keep_alive,
          }),
        };
        return new OllamaProvider(
          this.http,
          ollamaConfig.baseUrl,
          ollamaConfig,
        );
      }

      case "openai":
        return new OpenAIProvider(
          this.http,
          resolveProviderApiKey("openai", providerConfig.apiKey),
          providerConfig.baseUrl ?? "https://api.openai.com/v1",
        );

      case "anthropic":
        return new AnthropicProvider(
          this.http,
          resolveProviderApiKey("anthropic", providerConfig.apiKey),
          providerConfig.baseUrl ?? "https://api.anthropic.com",
        );

      case "openrouter":
        return new OpenRouterProvider(
          this.http,
          resolveProviderApiKey("openrouter", providerConfig.apiKey),
        );

      case "groq": {
        const groqConfig: GroqProviderConfig = {
          ...(providerConfig.baseUrl !== undefined && {
            baseUrl: providerConfig.baseUrl,
          }),
          ...(providerConfig.defaultModel !== undefined && {
            defaultModel: providerConfig.defaultModel,
          }),
        };
        return new GroqProvider(
          this.http,
          resolveProviderApiKey("groq", providerConfig.apiKey),
          groqConfig,
        );
      }

      case "gemini": {
        const geminiConfig: GeminiProviderConfig = {
          ...(providerConfig.baseUrl !== undefined && {
            baseUrl: providerConfig.baseUrl,
          }),
          ...(providerConfig.defaultModel !== undefined && {
            defaultModel: providerConfig.defaultModel,
          }),
        };
        return new GeminiProvider(
          this.http,
          resolveProviderApiKey("gemini", providerConfig.apiKey),
          geminiConfig,
        );
      }

      case "router":
        throw new Error(
          "The router provider is constructed from other providers; use ModelRouter instead.",
        );

      default:
        throw new Error(`Unknown provider: ${name}`);
    }
  }
}

function firstProvider(
  providers: ReadonlyMap<ProviderName, Provider>,
): ProviderName {
  for (const name of providers.keys()) {
    return name;
  }
  throw new Error("No providers available.");
}
