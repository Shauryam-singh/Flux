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
  GeminiContent,
  GeminiGenerateContentRequest,
  GeminiGenerateContentResponse,
  GeminiModelsResponse,
  GeminiPart,
} from "./gemini-types.js";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
// gemini-2.5-flash was retired by Google (404 "no longer available to new
// users"); 3.5-flash is the current general-purpose model on the free tier.
const DEFAULT_MODEL = "gemini-3.5-flash";

export interface GeminiProviderConfig {
  readonly baseUrl?: string;
  readonly defaultModel?: string;
}
export class GeminiProvider extends BaseProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;

  public constructor(
    http: HttpClient,
    apiKey: string,
    config?: GeminiProviderConfig,
  ) {
    super("gemini", DEFAULT_PROVIDER_METADATA.gemini!, http);

    this.apiKey = apiKey;
    this.defaultModel = config?.defaultModel ?? DEFAULT_MODEL;
    this.baseUrl = normalizeBaseUrl(config?.baseUrl ?? DEFAULT_BASE_URL);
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
      vision: true,
      embeddings: false,
      local: false,
    };
  }

  public getModels(): readonly ProviderModel[] {
    return [
      {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsVision: true,
        supportsTools: true,
        supportsStreaming: true,
        local: false,
      },
      {
        id: "gemini-3.5-flash",
        name: "Gemini 3.5 Flash",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsVision: true,
        supportsTools: true,
        supportsStreaming: true,
        local: false,
      },
      {
        id: "gemini-3.5-flash-lite",
        name: "Gemini 3.5 Flash Lite",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsVision: true,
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
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        vision: true,
        toolCalling: true,
        embeddings: false,
      });
    }
  }

  public async listModels(): Promise<readonly string[]> {
    const response = await this.http.get<GeminiModelsResponse>(
      `${this.baseUrl}/models?key=${encodeURIComponent(this.apiKey)}`,
    );

    return (response.data.models ?? [])
      .filter((model) => {
        const methods = model.supportedGenerationMethods;
        // Keep text-generation models only: the catalogue also contains TTS,
        // image, embedding and transcription models that would fail a chat
        // request if someone picked them in Settings.
        return methods === undefined || methods.includes("generateContent");
      })
      .map((model) => model.name.replace(/^models\//, ""))
      .filter((model) => model.length > 0);
  }

  public async complete(
    request: CompletionRequest,
  ): Promise<CompletionResponse> {
    const model = normalizeModel(request.model, this.defaultModel);
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const post = (payload: GeminiGenerateContentRequest) =>
      this.http.post<GeminiGenerateContentResponse>(url, payload, {
        "Content-Type": "application/json",
      });

    const body = this.buildRequest(request);
    let response = await post(body);
    let candidate = response.data.candidates?.[0];
    let text = extractText(candidate?.content?.parts ?? []);

    // Thinking models spend maxOutputTokens on hidden reasoning before any
    // visible text, so a tight budget (80 tokens for a factual question) can
    // come back with no parts (finishReason MAX_TOKENS) — an empty reply for
    // the user. Retry once with room for the answer itself; if still empty,
    // log both finish reasons so the cause stays visible.
    if (text.trim() === "") {
      const firstReason = candidate?.finishReason ?? "unknown";
      const retryBody = {
        ...body,
        generationConfig: {
          ...body.generationConfig,
          maxOutputTokens: Math.max((request.maxTokens ?? 1024) * 4, 1024),
        },
      };
      const retry = await post(retryBody);
      const retryCandidate = retry.data.candidates?.[0];
      const retryText = extractText(retryCandidate?.content?.parts ?? []);
      if (retryText.trim() !== "") {
        response = retry;
        candidate = retryCandidate;
        text = retryText;
      } else {
        console.warn(
          `[gemini] empty reply persisted finish=${firstReason}→${retryCandidate?.finishReason ?? "unknown"}`,
        );
      }
    }

    const result: CompletionResponse = { text };

    const usage = response.data.usageMetadata;
    if (usage?.promptTokenCount !== undefined) {
      result.inputTokens = usage.promptTokenCount;
    }
    if (usage?.candidatesTokenCount !== undefined) {
      result.outputTokens = usage.candidatesTokenCount;
    }
    if (candidate?.finishReason !== undefined) {
      result.finishReason = candidate.finishReason;
    }

    return result;
  }

  public async completeStream(
    request: CompletionRequest,
    callbacks: StreamingCallbacks,
  ): Promise<void> {
    const model = normalizeModel(request.model, this.defaultModel);

    // Gemini's free tier occasionally accepts a stream and then delivers
    // nothing for tens of seconds (or forever). Abort instead of hanging the
    // whole chat: no chunk for 15s, or 20s with zero visible tokens, and the
    // router moves on to the next target.
    const controller = new AbortController();
    const t0 = Date.now();
    let sawToken = false;
    let idleTimer = setTimeout(() => controller.abort(), 15000);
    const bumpIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), 15000);
    };

    try {
      const response = await fetch(
        `${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(this.buildRequest(request)),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        throw new Error(`Gemini API error: HTTP ${response.status}`);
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
        if (!sawToken && Date.now() - t0 > 20000) controller.abort();
        const { done, value } = await reader.read();
        if (done) break;
        bumpIdle();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;

          const data = line.slice(6).trim();
          if (!data || data === "[DONE]") continue;

          try {
            const parsed = JSON.parse(data) as GeminiGenerateContentResponse;
            const candidate = parsed.candidates?.[0];
            const text = extractText(candidate?.content?.parts ?? []);
            if (text.length > 0) {
              sawToken = true;
              fullText += text;
              callbacks.onToken?.(text);
            }
            if (parsed.usageMetadata?.promptTokenCount !== undefined) {
              inputTokens = parsed.usageMetadata.promptTokenCount;
            }
            if (parsed.usageMetadata?.candidatesTokenCount !== undefined) {
              outputTokens = parsed.usageMetadata.candidatesTokenCount;
            }
            if (candidate?.finishReason !== undefined) {
              finishReason = candidate.finishReason;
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
      clearTimeout(idleTimer);
      const err = error instanceof Error ? error : new Error(String(error));
      callbacks.onError?.(
        err.name === "AbortError"
          ? new Error(
              `Gemini stream timed out after ${Math.round((Date.now() - t0) / 1000)}s (no data)`,
            )
          : err,
      );
    } finally {
      clearTimeout(idleTimer);
    }
  }

  private buildRequest(
    request: CompletionRequest,
  ): GeminiGenerateContentRequest {
    const messages =
      request.messages && request.messages.length > 0
        ? request.messages
        : [{ role: "user", content: request.prompt }];

    const contents: GeminiContent[] = [];
    const systemParts: string[] = [];

    for (const message of messages) {
      if (message.role === "system") {
        if (message.content.trim().length > 0) {
          systemParts.push(message.content);
        }
        continue;
      }

      contents.push({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      });
    }

    // Images belong to the latest user turn.
    if (request.images && request.images.length > 0) {
      const last = contents[contents.length - 1];
      const imageParts = request.images.map(toInlineData);
      if (last) {
        contents[contents.length - 1] = {
          role: last.role,
          parts: [...last.parts, ...imageParts],
        };
      } else {
        contents.push({ role: "user", parts: imageParts });
      }
    }

    return {
      contents,
      ...(systemParts.length > 0 && {
        systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] },
      }),
      generationConfig: {
        ...(request.temperature !== undefined && {
          temperature: request.temperature,
        }),
        ...(request.maxTokens !== undefined && {
          maxOutputTokens: request.maxTokens,
        }),
      },
    };
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  return trimmed.endsWith("/v1beta") ? trimmed : `${trimmed}/v1beta`;
}

function normalizeModel(model: string, fallback: string): string {
  const cleaned = (model || fallback).replace(/^models\//, "");
  return cleaned === "default" ? fallback : cleaned;
}

function extractText(parts: readonly GeminiPart[]): string {
  return parts
    .map((part) => part.text ?? "")
    .join("")
    .trim();
}

function toInlineData(image: string): GeminiPart {
  const dataUrl = /^data:(?<mime>[^;]+);base64,(?<data>.*)$/.exec(image);
  if (dataUrl?.groups?.mime && dataUrl.groups.data !== undefined) {
    return {
      inlineData: {
        mimeType: dataUrl.groups.mime,
        data: dataUrl.groups.data,
      },
    };
  }

  return {
    inlineData: {
      mimeType: "image/png",
      data: image.replace(/^base64,/, ""),
    },
  };
}
