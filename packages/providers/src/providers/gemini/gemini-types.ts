export interface GeminiInlineData {
  readonly mimeType: string;
  readonly data: string;
}

export interface GeminiPart {
  readonly text?: string;
  readonly inlineData?: GeminiInlineData;
}

export interface GeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GeminiPart[];
}

export interface GeminiGenerationConfig {
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly responseMimeType?: string;
}

export interface GeminiGenerateContentRequest {
  readonly contents: readonly GeminiContent[];
  readonly systemInstruction?: {
    readonly parts: readonly GeminiPart[];
  };
  readonly generationConfig?: GeminiGenerationConfig;
}

export interface GeminiGenerateContentResponse {
  readonly candidates?: readonly {
    readonly content?: {
      readonly parts?: readonly GeminiPart[];
    };
    readonly finishReason?: string;
  }[];
  readonly usageMetadata?: {
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly totalTokenCount?: number;
  };
}

export interface GeminiModelsResponse {
  readonly models?: readonly {
    readonly name: string;
    readonly displayName?: string;
    readonly supportedGenerationMethods?: readonly string[];
  }[];
}
