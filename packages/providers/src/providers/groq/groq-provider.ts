import { BaseProvider } from "../../base/base-provider.js";
import type { ProviderCapabilities } from "../../capabilities/provider-capabilities.js";
import type { HttpClient } from "../../http/http-client.js";
import { DEFAULT_PROVIDER_METADATA } from "../../metadata/default-provider-metadata.js";
import type { ProviderModel } from "../../models/provider-model.js";
import type { CompletionRequest } from "../../types/completion-request.js";
import type {
  CompletionResponse,
  StreamingCallbacks,
} from "../../types/completion-response.js";

import type {
  GroqChatMessage,
  GroqChatRequest,
  GroqChatResponse,
  GroqModelsResponse,
} from "./groq-types.js";

const DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
// llama-3.3-70b-versatile was retired from the Groq catalogue (404
// model_not_found); gpt-oss-120b is the current flagship chat model.
const DEFAULT_MODEL = "openai/gpt-oss-120b";

export interface GroqProviderConfig {
  readonly baseUrl?: string;
  readonly defaultModel?: string;
}

/**
 * Groq exposes an OpenAI-compatible chat completions API, which makes it a
 * drop-in fast path for conversation, intent classification, and light coding.
 */
export class GroqProvider extends BaseProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;

  public constructor(
    http: HttpClient,
    apiKey: string,
    config?: GroqProviderConfig,
  ) {
    super("groq", DEFAULT_PROVIDER_METADATA.groq!, http);

    this.apiKey = apiKey;
    this.defaultModel = config?.defaultModel ?? DEFAULT_MODEL;
    this.baseUrl = (config?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  public async isAvailable(): Promise<boolean> {
    if (!this.apiKey) {
      return false;
    }

    try {
      await this.listModels();
      return true;
    } catch {
      return false;
    }
  }

  public getCapabilities(): ProviderCapabilities {
    return {
      chat: true,
      completion: true,
      streaming: true,
      tools: true,
      vision: false,
      embeddings: false,
      local: false,
    };
  }

  public getModels(): readonly ProviderModel[] {
    return [
      {
        id: "openai/gpt-oss-120b",
        name: "GPT-OSS 120B",
        contextWindow: 131_072,
        maxOutputTokens: 32_768,
        supportsVision: false,
        supportsTools: true,
        supportsStreaming: true,
        local: false,
      },
      {
        id: "qwen/qwen3.8-27b",
        name: "Qwen 3.8 27B",
        contextWindow: 131_072,
        maxOutputTokens: 16_384,
        supportsVision: false,
        supportsTools: true,
        supportsStreaming: true,
        local: false,
      },
      {
        id: "openai/gpt-oss-20b",
        name: "GPT-OSS 20B",
        contextWindow: 131_072,
        maxOutputTokens: 16_384,
        supportsVision: false,
        supportsTools: true,
        supportsStreaming: true,
        local: false,
      },
    ];
  }

  public async refreshMetadata(): Promise<void> {
    const models = await this.listModels();

    this.metadata.models.length = 0;

    for (const model of models) {
      this.metadata.models.push({
        id: model,
        displayName: model,
        contextWindow: 131_072,
        maxOutputTokens: 32_768,
        vision: false,
        toolCalling: true,
        embeddings: false,
      });
    }
  }

  public async listModels(): Promise<readonly string[]> {
    const response = await this.http.get<GroqModelsResponse>(
      `${this.baseUrl}/models`,
      { Authorization: `Bearer ${this.apiKey}` },
    );

    return (response.data.data ?? []).map((model) => model.id);
  }

  public async complete(
    request: CompletionRequest,
  ): Promise<CompletionResponse> {
    const body: GroqChatRequest = {
      model: normalizeModel(request.model, this.defaultModel),
      messages: buildMessages(request),
      stream: false,
      ...(request.temperature !== undefined && {
        temperature: request.temperature,
      }),
      ...(request.maxTokens !== undefined && {
        max_tokens: request.maxTokens,
      }),
    };

    const response = await this.http.post<GroqChatResponse>(
      `${this.baseUrl}/chat/completions`,
      body,
      {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
    );

    const choice = response.data.choices?.[0];
    const text = choice?.message?.content ?? "";

    const result: CompletionResponse = { text };

    if (response.data.usage?.prompt_tokens !== undefined) {
      result.inputTokens = response.data.usage.prompt_tokens;
    }
    if (response.data.usage?.completion_tokens !== undefined) {
      result.outputTokens = response.data.usage.completion_tokens;
    }
    if (choice?.finish_reason !== undefined) {
      result.finishReason = choice.finish_reason;
    }

    return result;
  }

  public async completeStream(
    request: CompletionRequest,
    callbacks: StreamingCallbacks,
  ): Promise<void> {
    const body: GroqChatRequest = {
      model: normalizeModel(request.model, this.defaultModel),
      messages: buildMessages(request),
      stream: true,
      ...(request.temperature !== undefined && {
        temperature: request.temperature,
      }),
      ...(request.maxTokens !== undefined && {
        max_tokens: request.maxTokens,
      }),
    };

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        throw new Error(`Groq API error: HTTP ${response.status}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("No response body");
      }

      const decoder = new TextDecoder();
      let fullText = "";
      let buffer = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let finishReason: string | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;

          const data = line.slice(6).trim();
          if (!data) continue;

          if (data === "[DONE]") continue;

          try {
            const parsed = JSON.parse(data) as GroqChatResponse & {
              choices?: readonly {
                delta?: { content?: string };
                finish_reason?: string;
              }[];
            };
            const choice = parsed.choices?.[0];
            const token = choice?.delta?.content ?? choice?.message?.content;
            if (token) {
              fullText += token;
              callbacks.onToken?.(token);
            }
            if (choice?.finish_reason !== undefined) {
              finishReason = choice.finish_reason;
            }
            if (parsed.usage?.prompt_tokens !== undefined) {
              inputTokens = parsed.usage.prompt_tokens;
            }
            if (parsed.usage?.completion_tokens !== undefined) {
              outputTokens = parsed.usage.completion_tokens;
            }
          } catch {
            // Ignore malformed SSE chunks.
          }
        }
      }

      callbacks.onDone?.({
        text: fullText,
        ...(inputTokens !== undefined && { inputTokens }),
        ...(outputTokens !== undefined && { outputTokens }),
        ...(finishReason !== undefined && { finishReason }),
      });
    } catch (error) {
      callbacks.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}

function normalizeModel(model: string, fallback: string): string {
  return !model || model === "default" ? fallback : model;
}

function buildMessages(request: CompletionRequest): GroqChatMessage[] {
  if (request.messages && request.messages.length > 0) {
    return request.messages.map((message) => ({
      role:
        message.role === "system" || message.role === "assistant"
          ? message.role
          : "user",
      content: message.content,
    }));
  }

  return [{ role: "user", content: request.prompt }];
}
