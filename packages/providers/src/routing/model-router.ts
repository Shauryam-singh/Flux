import type { InferenceTask } from "@ai-agent/shared";

import type { ProviderCapabilities } from "../capabilities/provider-capabilities.js";
import type { Provider } from "../interfaces/provider.js";
import { DEFAULT_PROVIDER_METADATA } from "../metadata/default-provider-metadata.js";
import type { ProviderMetadata } from "../metadata/provider-metadata.js";
import type { ProviderModel } from "../models/provider-model.js";
import type { CompletionRequest } from "../types/completion-request.js";
import type {
  CompletionResponse,
  StreamingCallbacks,
} from "../types/completion-response.js";
import type { ProviderName } from "../types/provider-name.js";

import {
  HARD_LOCAL_TASKS,
  type ProviderRouting,
  type RouterPreference,
  type RoutingTarget,
} from "./routing-types.js";

const DEFAULT_TASK: InferenceTask = "conversation";

/**
 * A Provider that owns several providers and picks one per inference task.
 * It intentionally has no dependency on the model factories so it can be
 * unit-tested with fakes.
 */
export class ModelRouter implements Provider {
  public readonly name: ProviderName = "router";

  public readonly metadata: ProviderMetadata;

  private readonly providers: ReadonlyMap<ProviderName, Provider>;
  private readonly routing: ProviderRouting;
  private readonly fallback: RoutingTarget;

  /** User override (LLM Source / Local LLM / Cloud LLM). Null = task table. */
  private preference: RouterPreference | null = null;

  public constructor(
    providers: ReadonlyMap<ProviderName, Provider>,
    routing: ProviderRouting,
    fallback: RoutingTarget,
  ) {
    this.metadata = structuredClone(DEFAULT_PROVIDER_METADATA.router!);
    this.providers = providers;
    this.routing = routing;
    this.fallback = fallback;
  }

  /**
   * Apply (or clear, with null) the user's model preference. Hot-swappable:
   * the next request picks it up, no rebuild needed.
   */
  public setPreference(preference: RouterPreference | null): void {
    this.preference = preference;
  }

  public getPreference(): RouterPreference | null {
    return this.preference;
  }

  /** Provider names this router can actually reach right now. */
  public availableProviders(): readonly ProviderName[] {
    return [...this.providers.keys()];
  }

  /**
   * Live model catalogue per configured provider (hits each provider's
   * `/models` endpoint). Used by the desktop Settings so the Cloud / Local
   * dropdowns only offer models that exist right now instead of a hardcoded
   * list that goes stale when a provider retires a model.
   *
   * A provider that fails (no key, offline, quota) contributes an empty list
   * rather than failing the whole call.
   */
  public async listProviderModels(): Promise<
    readonly {
      readonly provider: ProviderName;
      readonly local: boolean;
      readonly models: readonly string[];
    }[]
  > {
    return Promise.all(
      [...this.providers.entries()].map(async ([name, provider]) => {
        let models: readonly string[] = [];
        try {
          models = await provider.listModels();
        } catch {
          models = [];
        }
        return {
          provider: name,
          local: provider.getCapabilities().local,
          models,
        };
      }),
    );
  }

  public async isAvailable(): Promise<boolean> {
    return this.providers.size > 0;
  }

  public getCapabilities(): ProviderCapabilities {
    const capabilities: ProviderCapabilities[] = [
      ...this.providers.values(),
    ].map((provider) => provider.getCapabilities());

    return {
      chat: capabilities.some((c) => c.chat),
      completion: capabilities.some((c) => c.completion),
      streaming: capabilities.some((c) => c.streaming),
      tools: capabilities.some((c) => c.tools),
      vision: capabilities.some((c) => c.vision),
      embeddings: capabilities.some((c) => c.embeddings),
      local: capabilities.length > 0 && capabilities.every((c) => c.local),
    };
  }

  public getModels(): readonly ProviderModel[] {
    return uniqueModels(
      [...this.providers.values()].flatMap((provider) => provider.getModels()),
    );
  }

  public async listModels(): Promise<readonly string[]> {
    return this.getModels().map((model) => model.id);
  }

  public async refreshMetadata(): Promise<void> {
    await Promise.allSettled(
      [...this.providers.values()].map((provider) =>
        provider.refreshMetadata(),
      ),
    );

    this.metadata.models.length = 0;
    for (const model of this.getModels()) {
      this.metadata.models.push({
        id: model.id,
        displayName: model.name,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        vision: model.supportsVision,
        toolCalling: model.supportsTools,
        embeddings: false,
      });
    }
  }

  /** Ordered targets that would be tried for a task, filtered to providers
   *  that actually exist. Useful for diagnostics and tests. */
  public route(task: InferenceTask = DEFAULT_TASK): readonly RoutingTarget[] {
    return this.resolveTargets({ model: "default", prompt: "", task });
  }

  public async complete(
    request: CompletionRequest,
  ): Promise<CompletionResponse> {
    const targets = this.resolveTargets(request);
    const errors: string[] = [];

    for (const target of targets) {
      const provider = this.providers.get(target.provider);
      if (!provider) continue;

      try {
        const response = await provider.complete(
          withModel(request, target.model),
        );
        console.log(
          `[router] ${describeTask(request)} → ${target.provider}/${target.model}`,
        );
        return response;
      } catch (error) {
        const message = errorMessage(error);
        errors.push(`${target.provider}/${target.model}: ${message}`);
        // Say so when a target gives up and the next one is tried — without
        // this a silent fallback to another model is invisible.
        if (targets.length > 1) {
          console.warn(
            `[router] ${target.provider}/${target.model} failed (${message}) — trying the next target`,
          );
        }
      }
    }

    throw new Error(
      `All model targets failed (${describeTask(request)}): ${errors.join(" | ")}`,
    );
  }

  public async completeStream(
    request: CompletionRequest,
    callbacks: StreamingCallbacks,
  ): Promise<void> {
    const targets = this.resolveTargets(request);
    const errors: string[] = [];

    for (const target of targets) {
      const provider = this.providers.get(target.provider);
      if (!provider) continue;

      const targetRequest = withModel(request, target.model);
      let emitted = false;
      let finished: CompletionResponse | undefined;
      let failure: Error | undefined;

      try {
        if (provider.completeStream) {
          await provider.completeStream(targetRequest, {
            onToken: (token) => {
              emitted = true;
              callbacks.onToken?.(token);
            },
            onDone: (response) => {
              finished = response;
            },
            onError: (error) => {
              failure = error;
            },
          });
        } else {
          const response = await provider.complete(targetRequest);
          emitted = response.text.length > 0;
          if (emitted) callbacks.onToken?.(response.text);
          finished = response;
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }

      // A stream that "finished" with no visible text is a failure, not an
      // answer: cloud SSE endpoints return 200 with an empty body when
      // rate-limited. Treat it like an error so the next target is tried
      // instead of handing the user an empty reply.
      const emptyFinish =
        !emitted &&
        finished !== undefined &&
        (finished.text ?? "").trim() === "";

      if (!failure && !emptyFinish && (finished !== undefined || emitted)) {
        callbacks.onDone?.(finished ?? { text: "" });
        return;
      }

      // Once tokens have been streamed we can't silently retry without
      // producing a duplicated/mixed answer.
      if (emitted) {
        callbacks.onError?.(
          failure ??
            new Error(
              `Stream ended without a completion (${target.provider}/${target.model})`,
            ),
        );
        return;
      }

      errors.push(
        `${target.provider}/${target.model}: ${
          emptyFinish ? "stream returned no text" : errorMessage(failure)
        }`,
      );
    }

    callbacks.onError?.(
      new Error(
        `All model targets failed (${describeTask(request)}): ${errors.join(" | ")}`,
      ),
    );
  }

  private resolveTargets(request: CompletionRequest): readonly RoutingTarget[] {
    return this.applyPreference(this.resolveBaseTargets(request), request.task);
  }

  /** Target selection from the task table alone, ignoring user preference. */
  private resolveBaseTargets(
    request: CompletionRequest,
  ): readonly RoutingTarget[] {
    const explicitModel =
      request.model && request.model !== "default" ? request.model : null;

    if (explicitModel) {
      const targets = this.allTargets();

      // Prefer a provider that knows the exact model.
      const known = targets.filter(
        (target) =>
          target.model === explicitModel &&
          this.providers
            .get(target.provider)
            ?.getModels()
            .some((model) => model.id === explicitModel) === true,
      );
      if (known.length > 0) return dedupe(known);

      // Local providers accept arbitrary installed model names.
      const local = [...this.providers.entries()]
        .filter(([, provider]) => provider.getCapabilities().local)
        .map(
          ([name]): RoutingTarget => ({
            provider: name,
            model: explicitModel,
          }),
        );
      if (local.length > 0) return dedupe(local);

      // An explicit model might still belong to a provider whose static model
      // list is incomplete (e.g. newly released cloud model). Let the task
      // order decide, but keep the caller's model name.
      return dedupe(
        this.taskTargets(request.task).map((target) => ({
          ...target,
          model: explicitModel,
        })),
      );
    }

    return dedupe(this.taskTargets(request.task));
  }

  /**
   * Layer the user's LLM Source / model picks (desktop Settings) on top of
   * the task table.
   *
   * Guarantees:
   *  - never returns an empty list — routing always has somewhere to go;
   *  - `HARD_LOCAL_TASKS` (private/vision/offline/background) stay local even
   *    under "Cloud only", so picking cloud never turns private work into an
   *    upload;
   *  - with no preference set, the task table is returned untouched.
   */
  private applyPreference(
    targets: readonly RoutingTarget[],
    task: InferenceTask | undefined,
  ): readonly RoutingTarget[] {
    const preference = this.preference;
    if (preference == null) return targets;

    const source = preference.source ?? "auto";
    const hardLocal = task !== undefined && HARD_LOCAL_TASKS.has(task);
    const isLocal = (target: RoutingTarget): boolean =>
      this.providers.get(target.provider)?.getCapabilities().local === true;

    let selected = targets;

    if (hardLocal) {
      // Privacy guarantee: private/vision/offline/background data never
      // leaves the machine, whatever the task table (or a future edit to it)
      // says. Only local targets are eligible.
      const localOnly = targets.filter(isLocal);
      selected = localOnly.length > 0 ? localOnly : targets;
    } else if (source === "cloud") {
      const cloud = targets.filter((target) => !isLocal(target));
      selected =
        this.pinCloudTarget(cloud) ??
        (cloud.length > 0 ? cloud : targets.filter(isLocal));
    } else if (source === "local") {
      const localOnly = targets.filter(isLocal);
      selected = localOnly.length > 0 ? localOnly : targets;
    } else if (preference.cloudTarget != null) {
      // "auto" with an explicit cloud pick: hoist it to the front but keep
      // every other target (including local fallbacks) behind it.
      const cloud = targets.filter((target) => !isLocal(target));
      const pinned = this.pinCloudTarget(cloud);
      if (pinned != null) {
        selected = [...pinned, ...targets.filter(isLocal)];
      }
    }

    const localModel = preference.localModel;
    if (localModel != null && localModel !== "") {
      selected = selected.map((target) =>
        isLocal(target)
          ? { provider: target.provider, model: localModel }
          : target,
      );
    }

    return dedupe(selected);
  }

  /**
   * Put the user's cloud pick first. Returns null when the pick cannot be
   * honoured (unset, or its provider is not configured) so the caller can
   * fall back to the task table's own ordering.
   */
  private pinCloudTarget(
    cloud: readonly RoutingTarget[],
  ): readonly RoutingTarget[] | null {
    const pick = this.preference?.cloudTarget;
    if (pick == null || pick.model === "") return null;

    const match = cloud.find(
      (target) =>
        target.provider === pick.provider && target.model === pick.model,
    );
    if (match != null) {
      return [match, ...cloud.filter((target) => target !== match)];
    }
    // Not in this task's list — add it first if the provider exists at all.
    if (this.providers.has(pick.provider)) return [pick, ...cloud];
    return null;
  }

  private taskTargets(
    task: InferenceTask | undefined,
  ): readonly RoutingTarget[] {
    const configured =
      (task !== undefined ? this.routing[task] : undefined) ??
      this.routing[DEFAULT_TASK] ??
      [];

    return [...configured, this.fallback].filter((target) =>
      this.providers.has(target.provider),
    );
  }

  private allTargets(): readonly RoutingTarget[] {
    const configured = Object.values(this.routing).flatMap(
      (targets) => targets ?? [],
    );
    return [...configured, this.fallback];
  }
}

function withModel(
  request: CompletionRequest,
  model: string,
): CompletionRequest {
  return { ...request, model };
}

function dedupe(targets: readonly RoutingTarget[]): RoutingTarget[] {
  const seen = new Set<string>();
  const result: RoutingTarget[] = [];

  for (const target of targets) {
    const key = `${target.provider}/${target.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(target);
  }

  return result;
}

function uniqueModels(models: readonly ProviderModel[]): ProviderModel[] {
  const seen = new Set<string>();
  const result: ProviderModel[] = [];

  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    result.push(model);
  }

  return result;
}

function describeTask(request: CompletionRequest): string {
  return request.task ? `task=${request.task}` : `model=${request.model}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error === undefined) return "unknown error";
  return String(error);
}
