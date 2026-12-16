export interface GroqChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface GroqChatRequest {
  readonly model: string;
  readonly messages: readonly GroqChatMessage[];
  readonly temperature?: number;
  readonly max_tokens?: number;
  readonly stream?: boolean;
}

export interface GroqChatResponse {
  readonly choices?: readonly {
    readonly message?: {
      readonly content?: string;
    };
    readonly finish_reason?: string;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly total_tokens?: number;
  };
}

export interface GroqModelsResponse {
  readonly data?: readonly {
    readonly id: string;
    readonly owned_by?: string;
  }[];
}
