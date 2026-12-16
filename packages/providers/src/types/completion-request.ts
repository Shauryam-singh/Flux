import type { InferenceTask } from "@ai-agent/shared";

export interface CompletionRequest {
  readonly model: string;

  readonly prompt: string;

  /** What kind of thinking this request needs. Routing providers use this to
   *  pick a model tier; direct providers ignore it. */
  readonly task?: InferenceTask;

  /** Structured chat messages (system/user/assistant). When provided,
   *  providers should prefer this over the flat `prompt`. */
  readonly messages?: readonly { role: string; content: string }[];

  readonly temperature?: number;

  readonly maxTokens?: number;

  readonly stream?: boolean;

  readonly images?: readonly string[];
}
