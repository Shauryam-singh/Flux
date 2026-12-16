import type { InferenceTask } from "@ai-agent/shared";
import { describe, expect, it } from "vitest";

import type { ProviderCapabilities } from "../capabilities/provider-capabilities.js";
import type { Provider } from "../interfaces/provider.js";
import { DEFAULT_PROVIDER_METADATA } from "../metadata/default-provider-metadata.js";
import type { ProviderModel } from "../models/provider-model.js";
import { ModelRouter } from "../routing/model-router.js";
import {
  createDefaultModelRouting,
  type ProviderRouting,
} from "../routing/routing-types.js";
import type { CompletionRequest } from "../types/completion-request.js";
import type { ProviderName } from "../types/provider-name.js";

interface FakeOptions {
  readonly local?: boolean;
  readonly capabilities?: Partial<ProviderCapabilities>;
  readonly fail?: boolean;
  readonly model?: string;
}

function fakeProvider(name: ProviderName, options: FakeOptions = {}): Provider {
  const model = options.model ?? `${name}-model`;
  const capabilities: ProviderCapabilities = {
    chat: true,
    completion: true,
    streaming: true,
    tools: true,
    vision: false,
    embeddings: false,
    local: options.local ?? false,
    ...options.capabilities,
  };
  const providerModel: ProviderModel = {
    id: model,
    name: model,
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    supportsVision: capabilities.vision,
    supportsTools: capabilities.tools,
    supportsStreaming: capabilities.streaming,
    local: capabilities.local,
  };

  return {
    name,
    metadata: structuredClone(DEFAULT_PROVIDER_METADATA[name]!),
    isAvailable: async () => !options.fail,
    listModels: async () => [model],
    refreshMetadata: async () => undefined,
    complete: async (request: CompletionRequest) => {
      if (options.fail) {
        throw new Error(`${name} is down`);
      }
      return { text: `${name}/${request.model}` };
    },
    getCapabilities: () => capabilities,
    getModels: () => [providerModel],
  };
}

function routerWith(
  providers: ReadonlyArray<Provider>,
  routing: ProviderRouting,
): ModelRouter {
  return new ModelRouter(
    new Map(providers.map((provider) => [provider.name, provider])),
    routing,
    { provider: "ollama", model: "local-model" },
  );
}

function complete(
  router: ModelRouter,
  task: InferenceTask,
): Promise<{ text: string }> {
  return router.complete({ model: "default", prompt: "hello", task });
}

describe("ModelRouter", () => {
  const routing: ProviderRouting = {
    conversation: [{ provider: "groq", model: "groq-fast" }],
    complex: [{ provider: "gemini", model: "gemini-pro" }],
    coding: [{ provider: "gemini", model: "gemini-pro" }],
    background: [{ provider: "ollama", model: "local-model" }],
    private: [{ provider: "ollama", model: "local-model" }],
  };

  it("routes each task to its preferred provider", async () => {
    const router = routerWith(
      [
        fakeProvider("groq", { model: "groq-fast" }),
        fakeProvider("gemini", { model: "gemini-pro" }),
        fakeProvider("ollama", { model: "local-model", local: true }),
      ],
      routing,
    );

    await expect(complete(router, "conversation")).resolves.toEqual({
      text: "groq/groq-fast",
    });
    await expect(complete(router, "complex")).resolves.toEqual({
      text: "gemini/gemini-pro",
    });
    await expect(complete(router, "private")).resolves.toEqual({
      text: "ollama/local-model",
    });
  });

  it("keeps private and background work on the local provider", async () => {
    const router = routerWith(
      [
        fakeProvider("groq", { model: "groq-fast" }),
        fakeProvider("gemini", { model: "gemini-pro" }),
        fakeProvider("ollama", { model: "local-model", local: true }),
      ],
      routing,
    );

    const targets = router.route("private");
    expect(targets[0]).toEqual({
      provider: "ollama",
      model: "local-model",
    });
    expect(targets.some((target) => target.provider === "groq")).toBe(false);
    expect(targets.some((target) => target.provider === "gemini")).toBe(false);
  });

  it("falls back when the preferred provider fails", async () => {
    const router = routerWith(
      [
        fakeProvider("groq", { model: "groq-fast", fail: true }),
        fakeProvider("gemini", { model: "gemini-pro" }),
        fakeProvider("ollama", { model: "local-model", local: true }),
      ],
      {
        conversation: [
          { provider: "groq", model: "groq-fast" },
          { provider: "gemini", model: "gemini-pro" },
        ],
      },
    );

    await expect(complete(router, "conversation")).resolves.toEqual({
      text: "gemini/gemini-pro",
    });
  });

  it("routes an explicit local model away from cloud providers", async () => {
    const router = routerWith(
      [
        fakeProvider("groq", { model: "groq-fast" }),
        fakeProvider("ollama", { model: "custom:7b", local: true }),
      ],
      routing,
    );

    await expect(
      router.complete({
        model: "custom:7b",
        prompt: "hello",
        task: "conversation",
      }),
    ).resolves.toEqual({ text: "ollama/custom:7b" });
  });
});

describe("createDefaultModelRouting", () => {
  const defaults = () =>
    createDefaultModelRouting({
      localModel: "local-model",
      fallbackProvider: "ollama",
      fallbackModel: "local-model",
    });

  it("orders cloud providers before the local fallback", () => {
    const router = routerWith(
      [
        fakeProvider("groq"),
        fakeProvider("gemini"),
        fakeProvider("openrouter"),
        fakeProvider("ollama", { model: "local-model", local: true }),
      ],
      defaults(),
    );

    expect(
      router.route("conversation").map((target) => target.provider),
    ).toEqual(["groq", "gemini", "openrouter", "ollama"]);
    expect(router.route("coding").map((target) => target.provider)).toEqual([
      "gemini",
      "groq",
      "openrouter",
      "ollama",
    ]);
  });

  it("keeps private and offline work on the local provider", () => {
    const router = routerWith(
      [
        fakeProvider("groq"),
        fakeProvider("gemini"),
        fakeProvider("openrouter"),
        fakeProvider("ollama", { model: "local-model", local: true }),
      ],
      defaults(),
    );

    for (const task of ["private", "vision", "offline"] as const) {
      expect(router.route(task)).toEqual([
        { provider: "ollama", model: "local-model" },
      ]);
    }
  });

  it("drops cloud targets when their API key is missing", () => {
    const router = routerWith(
      [fakeProvider("ollama", { model: "local-model", local: true })],
      defaults(),
    );

    expect(
      router.route("conversation").map((target) => target.provider),
    ).toEqual(["ollama"]);
  });
});

describe("ModelRouter preference", () => {
  const routing: ProviderRouting = {
    conversation: [{ provider: "groq", model: "groq-fast" }],
    complex: [{ provider: "gemini", model: "gemini-pro" }],
    background: [{ provider: "ollama", model: "local-model" }],
    private: [{ provider: "ollama", model: "local-model" }],
  };

  const providers = () => [
    fakeProvider("groq", { model: "groq-fast" }),
    fakeProvider("gemini", { model: "gemini-pro" }),
    fakeProvider("ollama", { model: "local-model", local: true }),
  ];

  it("follows the task table when no preference is set", () => {
    const router = routerWith(providers(), routing);

    expect(router.getPreference()).toBeNull();
    expect(router.route("conversation")[0]).toEqual({
      provider: "groq",
      model: "groq-fast",
    });
  });

  it("restricts every task to local providers under source=local", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({ source: "local" });

    for (const task of ["conversation", "complex"] as const) {
      expect(router.route(task)).toEqual([
        { provider: "ollama", model: "local-model" },
      ]);
    }
  });

  it("pins the chosen cloud model for cloud-safe tasks", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({
      source: "cloud",
      cloudTarget: { provider: "gemini", model: "gemini-pro" },
    });

    expect(router.route("conversation")).toEqual([
      { provider: "gemini", model: "gemini-pro" },
      { provider: "groq", model: "groq-fast" },
    ]);
  });

  it("keeps private and background work local under source=cloud", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({
      source: "cloud",
      cloudTarget: { provider: "gemini", model: "gemini-pro" },
    });

    for (const task of ["private", "background"] as const) {
      expect(router.route(task)).toEqual([
        { provider: "ollama", model: "local-model" },
      ]);
    }
  });

  it("forces private work local even if the task table points at a cloud provider", () => {
    const router = routerWith(providers(), {
      ...routing,
      private: [{ provider: "groq", model: "groq-fast" }],
    });
    router.setPreference({ source: "cloud" });

    expect(router.route("private")).toEqual([
      { provider: "ollama", model: "local-model" },
    ]);
  });

  it("ignores a cloud target whose provider is not configured", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({
      source: "cloud",
      cloudTarget: { provider: "openrouter", model: "openai/gpt-4.1" },
    });

    expect(
      router.route("conversation").map((target) => target.provider),
    ).toEqual(["groq"]);
  });

  it("falls back to local when cloud is selected but nothing cloud is left", () => {
    const router = routerWith(
      [fakeProvider("ollama", { model: "local-model", local: true })],
      routing,
    );
    router.setPreference({ source: "cloud" });

    expect(router.route("conversation")).toEqual([
      { provider: "ollama", model: "local-model" },
    ]);
  });

  it("applies the chosen local model to every local target", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({ source: "auto", localModel: "qwen3:4b" });

    expect(router.route("private")).toEqual([
      { provider: "ollama", model: "qwen3:4b" },
    ]);
    expect(router.route("conversation")).toContainEqual({
      provider: "ollama",
      model: "qwen3:4b",
    });
  });

  it("hoists an explicit cloud pick under source=auto", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({
      source: "auto",
      cloudTarget: { provider: "gemini", model: "gemini-pro" },
    });

    expect(router.route("conversation")).toEqual([
      { provider: "gemini", model: "gemini-pro" },
      { provider: "groq", model: "groq-fast" },
      { provider: "ollama", model: "local-model" },
    ]);
  });

  it("sends requests to the preferred provider via complete()", async () => {
    const router = routerWith(providers(), routing);
    router.setPreference({
      source: "cloud",
      cloudTarget: { provider: "gemini", model: "gemini-pro" },
    });

    await expect(complete(router, "conversation")).resolves.toEqual({
      text: "gemini/gemini-pro",
    });
  });

  it("restores the task table when the preference is cleared", () => {
    const router = routerWith(providers(), routing);
    router.setPreference({ source: "local" });
    expect(router.route("conversation")[0]?.provider).toBe("ollama");

    router.setPreference(null);
    expect(router.getPreference()).toBeNull();
    expect(router.route("conversation")[0]?.provider).toBe("groq");
  });
});
