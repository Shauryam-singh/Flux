import type { InferenceTask } from "@ai-agent/shared";

import type { ProviderName } from "../types/provider-name.js";

export interface RoutingTarget {
  readonly provider: ProviderName;
  readonly model: string;
}

/**
 * Ordered targets per task. The first healthy target wins; later entries are
 * fallbacks. Missing tasks fall back to `conversation`.
 */
export type ProviderRouting = Partial<
  Record<InferenceTask, readonly RoutingTarget[]>
>;

/**
 * Where the user wants models to come from (desktop Settings → LLM Source).
 * `auto` keeps the task table untouched.
 */
export type LlmSource = "auto" | "local" | "cloud";

/**
 * Runtime override layered on top of the task routing table. Set from the
 * desktop Settings (LLM Source / Local LLM / Cloud LLM) via `POST /config`.
 *
 * An absent preference is equivalent to `{ source: "auto" }`, so the default
 * behaviour is unchanged until someone actually picks something.
 */
export interface RouterPreference {
  readonly source?: LlmSource;
  /**
   * Preferred cloud target, parsed from the Settings value
   * `"provider:model"`. Only applied when that provider is configured.
   */
  readonly cloudTarget?: RoutingTarget;
  /** Model to use for every local target. */
  readonly localModel?: string;
}

/**
 * Tasks whose data must never leave the machine — screen captures, clipboard,
 * credentials, files. The user's LLM Source choice is deliberately ignored for
 * these: picking "Cloud only" must not turn private work into an upload.
 */
export const HARD_LOCAL_TASKS: ReadonlySet<InferenceTask> = new Set([
  "private",
  "vision",
  "offline",
  "background",
]);

export interface DefaultRoutingOptions {
  /** Provider used for local, private, and offline work. */
  readonly localProvider?: ProviderName;
  /** Model to use when the caller asks for a model but wants context-aware
   *  truncation / warm local handling. */
  readonly localModel: string;
  /** Smaller local model for cheap background work, when installed. */
  readonly fastLocalModel?: string;
  /** Provider/model that should always be the last resort. */
  readonly fallbackProvider: ProviderName;
  readonly fallbackModel: string;
}

/**
 * Sensible defaults for Flux:
 *   - Groq: conversation, small talk, fast intent classification
 *   - Gemini: complex reasoning and coding
 *   - OpenRouter: cloud-to-cloud fallback when a primary provider is down
 *   - Ollama: background cognition, private/screen data, offline
 *
 * Every cloud task degrades to a local model, so Flux keeps working when keys
 * are missing or a provider is down. Private tasks never leave the machine.
 */
export function createDefaultModelRouting(
  options: DefaultRoutingOptions,
): ProviderRouting {
  const localProvider = options.localProvider ?? "ollama";
  const local: RoutingTarget = {
    provider: localProvider,
    model: options.localModel,
  };
  const localFast: RoutingTarget = {
    provider: localProvider,
    model: options.fastLocalModel ?? options.localModel,
  };
  const fallback: RoutingTarget = {
    provider: options.fallbackProvider,
    model: options.fallbackModel,
  };
  const fallbackTargets =
    fallback.provider === local.provider && fallback.model === local.model
      ? []
      : [fallback];
  // Alternative provider — only included when OPENROUTER_API_KEY is set;
  // the router filters out targets whose provider is not configured.
  const alternative: RoutingTarget = {
    provider: "openrouter",
    model: "openai/gpt-4.1",
  };

  return {
    conversation: [
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.5-flash" },
      alternative,
      local,
      ...fallbackTargets,
    ],
    smalltalk: [
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      alternative,
      localFast,
      ...fallbackTargets,
    ],
    intent: [
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      { provider: "gemini", model: "gemini-3.5-flash" },
      alternative,
      local,
      ...fallbackTargets,
    ],
    complex: [
      { provider: "gemini", model: "gemini-3.5-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      alternative,
      local,
      ...fallbackTargets,
    ],
    coding: [
      { provider: "gemini", model: "gemini-3.5-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      alternative,
      local,
      ...fallbackTargets,
    ],
    background: [local, ...fallbackTargets],
    private: [local],
    vision: [local],
    offline: [local],
  };
}
