import { createServer } from "node:http";
import {
  type AutomationCallbacks,
  AutomationEngine,
  analyzeScreenContext,
} from "@ai-agent/automation";
import { createFlux, type FluxConfig } from "@ai-agent/cli/flux";
import { loadFluxEnv } from "@ai-agent/config";
import type {
  LlmSource,
  ModelRouter,
  ProviderName,
  RouterPreference,
  RoutingTarget,
} from "@ai-agent/providers";
import { classifyInferenceTask } from "@ai-agent/shared";
import { WhisperEngine } from "@ai-agent/voice-stt";
import { PiperEngine } from "@ai-agent/voice-tts";

// Load the repository `.env` before any provider is constructed: the API runs
// from `apps/api` while the keys live in the root `.env`.
loadFluxEnv();

const PORT = parseInt(process.env.FLUX_API_PORT ?? "3141", 10);

const fluxConfig: FluxConfig = {
  // Route by task: Groq for chat, Gemini for complex/coding, Ollama for
  // background and private work. Providers without keys are skipped.
  provider: "router",
  model: process.env.FLUX_MODEL ?? "qwen2.5:0.5b",
  enableModelRouting: process.env.FLUX_DISABLE_MODEL_ROUTING !== "1",
  providerConfigs: {
    ollama: {
      baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434",
      defaultModel: process.env.OLLAMA_MODEL ?? "qwen2.5:0.5b",
    },
    groq: {
      baseUrl: process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1",
      defaultModel: process.env.GROQ_MODEL ?? "openai/gpt-oss-120b",
    },
    gemini: {
      baseUrl:
        process.env.GEMINI_BASE_URL ??
        "https://generativelanguage.googleapis.com",
      defaultModel: process.env.GEMINI_MODEL ?? "gemini-3.5-flash",
    },
  },
};

const flux = createFlux(fluxConfig);

// ─── Automation Engine (behavior learning, context profiles, proactive suggestions) ──
const automationCallbacks: AutomationCallbacks = {
  onModeChange: (mode, profile) => {
    console.log(
      `[automation] Mode changed: ${mode}${profile ? ` (profile: ${profile.name})` : ""}`,
    );
  },
  onSuggestion: (suggestion) => {
    console.log(
      `[automation] Suggestion: ${suggestion.title} (confidence: ${suggestion.confidence})`,
    );
  },
};
const automation = new AutomationEngine(undefined, automationCallbacks);

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  // Suppress EPIPE from piper TTS — the process died but it's not fatal
  if ((err as NodeJS.ErrnoException).code === "EPIPE") return;
  console.error("[uncaughtException]", err);
});
process.on("exit", (code) => {
  console.error(`[exit] code=${code}`);
});
process.on("SIGTERM", () => {
  console.error("[SIGTERM] received");
});
process.on("SIGINT", () => {
  console.error("[SIGINT] received");
});
process.on("beforeExit", (code) => {
  console.error(`[beforeExit] code=${code}`);
});

// Start background cognition loop (observe → think → update → sleep → repeat)
flux.runtime.start();

const stt = new WhisperEngine();
const tts = new PiperEngine();

// TTS Queue to prevent overlapping speech and serialize requests
interface TTSQueueItem {
  text: string;
  resolve: (buffer: Buffer) => void;
  reject: (error: Error) => void;
}

const ttsQueue: TTSQueueItem[] = [];
let ttsProcessing = false;

async function processTTSQueue(): Promise<void> {
  if (ttsProcessing || ttsQueue.length === 0) return;
  ttsProcessing = true;

  while (ttsQueue.length > 0) {
    const item = ttsQueue.shift()!;

    try {
      await tts.initialize();
      const audio = await tts.synthesize(item.text);
      item.resolve(audio);
    } catch (err) {
      item.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  ttsProcessing = false;
}

function queueTTS(text: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    ttsQueue.push({ text, resolve, reject });
    void processTTSQueue();
  });
}

// Pre-warm TTS engine at startup to avoid first-request delay
void tts.initialize().catch(() => {
  // Best-effort - will retry on first request
});

interface ChatRequest {
  message: string;
}

interface ChatResponse {
  reply: string;
  sessionId: string;
}

function parseBody(req: import("node:http").IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(
  res: import("node:http").ServerResponse,
  status: number,
  data: unknown,
) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

const VALID_SOURCES = new Set(["auto", "local", "cloud"]);

/**
 * Catalogue entries that are not chat models: speech-to-text, text-to-speech,
 * image, embedding, moderation and classifier endpoints. They show up in the
 * provider `/models` lists but would fail a completion request if someone
 * picked them in Settings.
 */
const NON_CHAT_MODEL =
  /whisper|prompt-guard|embedding|transcribe|tts|image|audio|lyria|nano-banana|orpheus|moderation|guard|rerank|deep-research|antigravity|robotics|computer-use|\baqa\b/i;

function isChatModel(model: string): boolean {
  return !NON_CHAT_MODEL.test(model);
}

/**
 * Translate the desktop Settings payload (`{ llmSource, cloudModel, model }`)
 * into a router preference. `cloudModel` is the select value
 * `"provider:model"`; `model` is the chosen Ollama model.
 *
 * Unknown providers are not rejected here — the router ignores any target
 * whose provider isn't configured, so a stale dropdown entry degrades to the
 * task table instead of failing the request.
 */
function buildRouterPreference(raw: Record<string, unknown>): RouterPreference {
  const source = raw.llmSource ?? "auto";
  if (typeof source !== "string" || !VALID_SOURCES.has(source)) {
    throw new Error(`llmSource must be one of: auto, local, cloud`);
  }

  // Built mutable, returned as the readonly RouterPreference.
  const preference: {
    source: LlmSource;
    cloudTarget?: RoutingTarget;
    localModel?: string;
  } = { source: source as LlmSource };

  if (typeof raw.cloudModel === "string" && raw.cloudModel.includes(":")) {
    const separator = raw.cloudModel.indexOf(":");
    const provider = raw.cloudModel.slice(0, separator);
    const model = raw.cloudModel.slice(separator + 1);
    if (provider !== "router" && provider !== "" && model !== "") {
      preference.cloudTarget = {
        provider: provider as ProviderName,
        model,
      };
    }
  }

  if (typeof raw.model === "string" && raw.model.trim() !== "") {
    preference.localModel = raw.model.trim();
  }

  return preference;
}

function describePreference(preference: RouterPreference | null): string {
  if (preference == null) return "auto (task table)";
  const parts = [`source=${preference.source}`];
  if (preference.cloudTarget) {
    parts.push(
      `cloud=${preference.cloudTarget.provider}:${preference.cloudTarget.model}`,
    );
  }
  if (preference.localModel) parts.push(`local=${preference.localModel}`);
  return parts.join(" ");
}

function wavToFloat32(buffer: Buffer): Float32Array {
  if (buffer.length < 44) return new Float32Array(0);
  const dataOffset = 44;
  const dataLength = buffer.length - dataOffset;
  const sampleCount = Math.floor(dataLength / 2);
  const result = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const offset = dataOffset + i * 2;
    const sample = buffer.readInt16LE(offset);
    result[i] = sample / 32768;
  }
  return result;
}

const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    sendJson(res, 200, { status: "ok", version: "0.1.0" });
    return;
  }

  // ─── Model routing preference (desktop Settings → LLM Source) ───
  if (req.method === "GET" && req.url === "/config/models") {
    try {
      const router = flux.runtime.provider as Partial<ModelRouter>;
      const catalog =
        typeof router.listProviderModels === "function"
          ? await router.listProviderModels()
          : [];

      sendJson(res, 200, {
        providers: catalog.map((entry) => ({
          provider: entry.provider,
          local: entry.local,
          models: entry.models.filter(isChatModel),
        })),
      });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/config") {
    const preference = flux.runtime.getRouterPreference();
    sendJson(res, 200, {
      llmSource: preference?.source ?? "auto",
      cloudModel: preference?.cloudTarget
        ? `${preference.cloudTarget.provider}:${preference.cloudTarget.model}`
        : null,
      localModel: preference?.localModel ?? null,
    });
    return;
  }

  if (req.method === "POST" && req.url === "/config") {
    try {
      const body = await parseBody(req);
      const raw = JSON.parse(body.toString() || "{}") as Record<string, unknown>;
      const preference = buildRouterPreference(raw);
      flux.runtime.setRouterPreference(preference);
      console.log(`[config] router preference → ${describePreference(preference)}`);
      sendJson(res, 200, {
        ok: true,
        llmSource: preference?.source ?? "auto",
        cloudModel: preference?.cloudTarget
          ? `${preference.cloudTarget.provider}:${preference.cloudTarget.model}`
          : null,
        localModel: preference?.localModel ?? null,
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/chat/stream") {
    try {
      const body = await parseBody(req);
      const { message } = JSON.parse(body.toString()) as ChatRequest;

      if (!message || typeof message !== "string") {
        sendJson(res, 400, { error: "message is required" });
        return;
      }

      // SSE headers
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });

      let fullText = "";

      if (flux.runtime.processStream) {
        // Full pipeline: structured messages (personality + system context +
        // history + current input), think:false, maxTokens cap — same as the
        // non-streaming /chat path so qwen3 doesn't dump reasoning.
        await flux.runtime.processStream(message, {
          onToken: (token: string) => {
            fullText += token;
            res.write(`data: ${JSON.stringify({ token, done: false })}\n\n`);
          },
          onDone: (text: string) => {
            res.write(
              `data: ${JSON.stringify({ token: "", done: true, text })}\n\n`,
            );
            res.end();
          },
          onError: (error: Error) => {
            res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
            res.end();
          },
          onStatus: (status: string) => {
            res.write(`data: ${JSON.stringify({ status })}\n\n`);
          },
        });
      } else {
        // Legacy fallback path
        await flux.session.memory.add("user", message);
        const history = await flux.session.memory.history();
        const messages = history
          .map((m) => `${m.role}: ${m.content}`)
          .join("\n");
        const prompt = `You are Flux — not a chatbot. You're a friend. Talk like a real person — casual, natural, witty. Match the user's energy. No "As an AI..." or "I'd be happy to help!" Just be genuine.\n\nConversation:\n${messages}\n\nFlux:`;

        if (flux.llmProvider.completeStream) {
          await flux.llmProvider.completeStream(
            {
              model: "default",
              prompt,
              temperature: 0.7,
              task: classifyInferenceTask(prompt),
            },
            {
              onToken: (token: string) => {
                fullText += token;
                res.write(
                  `data: ${JSON.stringify({ token, done: false })}\n\n`,
                );
              },
              onDone: async () => {
                await flux.session.memory.add("assistant", fullText);
                res.write(
                  `data: ${JSON.stringify({ token: "", done: true, text: fullText })}\n\n`,
                );
                res.end();
              },
              onError: (error: Error) => {
                res.write(
                  `data: ${JSON.stringify({ error: error.message })}\n\n`,
                );
                res.end();
              },
            },
          );
        } else {
          const response = await flux.llmProvider.complete({
            model: "default",
            prompt,
            temperature: 0.7,
            task: classifyInferenceTask(prompt),
          });
          fullText = response.text;
          await flux.session.memory.add("assistant", fullText);
          res.write(
            `data: ${JSON.stringify({ token: fullText, done: false })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ token: "", done: true, text: fullText })}\n\n`,
          );
          res.end();
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      res.write(`data: ${JSON.stringify({ error })}\n\n`);
      res.end();
    }
    return;
  }

  // ─── SSE Event Stream ──────────────────────────────────────────
  if (req.method === "GET" && req.url === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    // Send initial snapshot
    try {
      const snapshot = await flux.runtime.getStreamingSnapshot();
      res.write(
        `data: ${JSON.stringify({ type: "snapshot", ...snapshot })}\n\n`,
      );
    } catch {
      // Best-effort
    }

    // Subscribe to tick events
    const unsubscribeTick = flux.runtime.onTick(async (event) => {
      try {
        const snapshot = await flux.runtime.getStreamingSnapshot();
        res.write(
          `data: ${JSON.stringify({ type: "tick", tickNumber: event.tickNumber, timestamp: event.timestamp, duration: event.duration, observations: event.observations, ...snapshot })}\n\n`,
        );
      } catch {
        // Best-effort — send minimal tick data
        res.write(
          `data: ${JSON.stringify({ type: "tick", tickNumber: event.tickNumber, timestamp: event.timestamp, duration: event.duration, observations: event.observations })}\n\n`,
        );
      }
    });

    // Subscribe to proactive messages — forward as SSE events
    const unsubscribeProactive = flux.runtime.onProactiveMessage((msgJson) => {
      try {
        res.write(
          `data: ${JSON.stringify({ type: "proactive_message", ...JSON.parse(msgJson) })}\n\n`,
        );
      } catch {
        // Best-effort
      }
    });

    // Subscribe to proactive speech — forward as SSE event with TTS URL
    const unsubscribeSpeak = flux.runtime.onProactiveSpeak((text: string) => {
      try {
        res.write(
          `data: ${JSON.stringify({ type: "proactive_speak", text, timestamp: Date.now() })}\n\n`,
        );
      } catch {
        // Best-effort
      }
    });

    // Heartbeat every 15s to keep connection alive
    const heartbeat = setInterval(() => {
      res.write(`: heartbeat\n\n`);
    }, 15000);

    // Cleanup on disconnect
    req.on("close", () => {
      unsubscribeTick();
      unsubscribeProactive();
      unsubscribeSpeak();
      clearInterval(heartbeat);
    });

    return;
  }

  // ─── One-shot state fetch ──────────────────────────────────────
  if (req.method === "GET" && req.url === "/state") {
    try {
      const snapshot = await flux.runtime.getStreamingSnapshot();
      sendJson(res, 200, snapshot);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/chat") {
    const t0 = Date.now();
    try {
      const body = await parseBody(req);
      const t1 = Date.now();
      const { message } = JSON.parse(body.toString()) as ChatRequest;

      if (!message || typeof message !== "string") {
        sendJson(res, 400, { error: "message is required" });
        return;
      }

      const reply = await flux.process(message);
      const t2 = Date.now();
      console.log(
        `[timing] /chat total=${t2 - t0}ms parse=${t1 - t0}ms process=${t2 - t1}ms`,
      );

      const response: ChatResponse = {
        reply,
        sessionId: flux.session.id,
      };

      sendJson(res, 200, response);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Chat History ────────────────────────────────────────────────
  if (req.method === "GET" && req.url?.startsWith("/chat/history")) {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      const limit = parseInt(url.searchParams.get("limit") ?? "40", 10);
      const history = await flux.session.memory.history();
      const recent = history.slice(-limit);
      sendJson(res, 200, { messages: recent });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/voice/transcribe") {
    try {
      const body = await parseBody(req);
      const json = JSON.parse(body.toString()) as {
        audio?: string;
        sampleRate?: number;
      };

      if (!json.audio) {
        sendJson(res, 400, { error: "audio (base64) is required" });
        return;
      }

      await stt.initialize();

      const audioBuffer = Buffer.from(json.audio, "base64");
      const audioFloat = wavToFloat32(audioBuffer);
      const sampleRate = json.sampleRate ?? 16000;

      const text = await stt.transcribe(audioFloat, sampleRate);

      sendJson(res, 200, { text });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/voice/speak") {
    try {
      const body = await parseBody(req);
      const json = JSON.parse(body.toString()) as {
        text?: string;
        voice?: string;
        speed?: number;
        pitch?: number;
        volume?: number;
      };

      if (!json.text || typeof json.text !== "string") {
        sendJson(res, 400, { error: "text is required" });
        return;
      }

      // Strip emoji from text before TTS
      const cleanText = json.text
        .replace(/[\u{1F600}-\u{1F64F}]/gu, "")
        .replace(/[\u{1F300}-\u{1F5FF}]/gu, "")
        .replace(/[\u{1F680}-\u{1F6FF}]/gu, "")
        .replace(/[\u{1F1E0}-\u{1F1FF}]/gu, "")
        .replace(/[\u{2600}-\u{26FF}]/gu, "")
        .replace(/[\u{2700}-\u{27BF}]/gu, "")
        .replace(/[\u{FE00}-\u{FE0F}]/gu, "")
        .replace(/[\u{200D}]/gu, "")
        .replace(/[\u{1F900}-\u{1F9FF}]/gu, "")
        .replace(/[\u{1FA00}-\u{1FAFF}]/gu, "")
        .replace(/[\u{2300}-\u{23FF}]/gu, "")
        .replace(/\s{2,}/g, " ")
        .trim();

      // Use TTS queue to prevent overlapping speech
      const audio = await queueTTS(cleanText);

      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Access-Control-Allow-Origin": "*",
        "Content-Length": audio.length,
      });
      res.end(audio);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Proactive Messages ───────────────────────────────────────
  if (req.method === "GET" && req.url?.startsWith("/proactive/messages")) {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      const limit = parseInt(url.searchParams.get("limit") ?? "20", 10);
      const messages = flux.runtime.getProactiveMessages(limit);
      sendJson(res, 200, { messages });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Auto-Response Trigger ────────────────────────────────────
  if (req.method === "POST" && req.url === "/proactive/trigger") {
    try {
      const body = await parseBody(req);
      const json = JSON.parse(body.toString()) as {
        source?: string;
        event?: string;
        context?: Record<string, unknown>;
      };

      if (!json.source || !json.event) {
        sendJson(res, 400, { error: "source and event are required" });
        return;
      }

      // Fire and forget — don't block the response
      void flux.runtime.triggerAutoResponse({
        source: json.source,
        event: json.event,
        ...(json.context != null ? { context: json.context } : {}),
      });

      sendJson(res, 202, { accepted: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Suggestion Action ────────────────────────────────────────
  if (req.method === "POST" && req.url?.startsWith("/suggestions/")) {
    try {
      const suggestionId = req.url.split("/suggestions/")[1]?.split("?")[0];
      const body = await parseBody(req);
      const json = JSON.parse(body.toString()) as {
        action?: string;
      };

      if (!suggestionId) {
        sendJson(res, 400, { error: "suggestion id is required" });
        return;
      }

      // Find the suggestion and trigger a conversation about it
      const suggestions = flux.runtime.getProactiveMessages(50);
      const suggestion = suggestions.find(
        (s: { id: string }) => s.id === suggestionId,
      );

      if (!suggestion) {
        sendJson(res, 404, { error: "suggestion not found" });
        return;
      }

      // Process the suggestion as a user message to get an intelligent response
      const response = await flux.process(
        json.action === "dismiss"
          ? `User dismissed suggestion: "${suggestion.content}"`
          : `User asked about: "${suggestion.content}". Provide a helpful, actionable response.`,
      );

      // Track dismissal for learning (Tier 3)
      if (json.action === "dismiss") {
        flux.runtime.recordSuggestionDismissal(
          suggestionId,
          suggestion.content,
        );
      }

      sendJson(res, 200, { reply: response, suggestionId });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/services") {
    sendJson(res, 200, {
      services: [
        { name: "chat", description: "General conversation" },
        { name: "coding", description: "Code assistant" },
        { name: "search", description: "Web search" },
        { name: "system", description: "System control" },
        { name: "reminders", description: "Reminders & notes" },
        { name: "files", description: "File manager" },
        { name: "voice", description: "Voice transcription and speech" },
        {
          name: "attention",
          description: "Event filtering and prioritization",
        },
        {
          name: "cognitive",
          description: "Reasoning, goals, and decision engine",
        },
      ],
    });
    return;
  }

  if (req.method === "POST" && req.url === "/attention/process") {
    try {
      const body = await parseBody(req);
      const event = JSON.parse(body.toString()) as {
        source: string;
        title: string;
        detail: string;
      };

      if (!event.source || !event.title) {
        sendJson(res, 400, { error: "source and title are required" });
        return;
      }

      const result = flux.processEvent({
        source: event.source as import("@ai-agent/attention").ObservationSource,
        title: event.title,
        detail: event.detail ?? "",
      });

      sendJson(res, 200, result);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/attention/stats") {
    const stats = flux.runtime.attention.getStats();
    sendJson(res, 200, stats);
    return;
  }

  if (req.method === "GET" && req.url === "/cognitive/state") {
    const state = flux.runtime.cognitive.getState();
    sendJson(res, 200, {
      world: state.world,
      activeGoal: state.activeGoal,
      goals: state.goals,
      memoryUtilization: state.memory.utilization,
      reasoningState: state.reasoningState,
      stats: {
        totalCycles: state.totalCycles,
        totalThoughts: state.totalThoughts,
        totalActions: state.totalActions,
        lastCycleDuration: state.lastCycleDuration,
      },
    });
    return;
  }

  if (req.method === "POST" && req.url === "/cognitive/observe") {
    try {
      const body = await parseBody(req);
      const event = JSON.parse(body.toString()) as {
        source: string;
        title: string;
        detail: string;
      };

      if (!event.source || !event.title) {
        sendJson(res, 400, { error: "source and title are required" });
        return;
      }

      const result = flux.processEvent({
        source: event.source as import("@ai-agent/attention").ObservationSource,
        title: event.title,
        detail: event.detail ?? "",
      });

      sendJson(res, 200, { processed: true, action: result.action });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/cognitive/message") {
    try {
      const body = await parseBody(req);
      const { message } = JSON.parse(body.toString()) as { message?: string };

      if (!message || typeof message !== "string") {
        sendJson(res, 400, { error: "message is required" });
        return;
      }

      flux.runtime.cognitive.message(message);
      const state = flux.runtime.cognitive.getState();

      sendJson(res, 200, {
        activeGoal: state.activeGoal,
        goals: state.goals,
        memoryUtilization: state.memory.utilization,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/cognitive/reason") {
    try {
      const result = await flux.runtime.cognitive.forceCycle("user_message");
      sendJson(res, 200, {
        thoughts: result.thoughts,
        recommendedAction: result.recommendedAction,
        confidence: result.confidence,
        durationMs: result.durationMs,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/cognitive/goals") {
    const state = flux.runtime.cognitive.getState();
    sendJson(res, 200, {
      active: state.activeGoal,
      all: state.goals,
    });
    return;
  }

  // ─── Goals (full detail) ────────────────────────────────────────
  if (req.method === "GET" && req.url === "/goals") {
    const goals = flux.runtime.goalManager.getAll();
    sendJson(res, 200, { goals });
    return;
  }

  // ─── Memory stats ──────────────────────────────────────────────
  if (req.method === "GET" && req.url === "/memory/stats") {
    const stats = flux.runtime.memory.getStats();
    sendJson(res, 200, stats);
    return;
  }

  // ─── All memories (for memory page UI) ─────────────────────────
  if (req.method === "GET" && req.url === "/memory/all") {
    const limit = parseInt(
      new URL(req.url ?? "/", `http://localhost:${PORT}`).searchParams.get(
        "limit",
      ) ?? "50",
      10,
    );
    const allTypes: Array<
      | "semantic"
      | "episodic"
      | "procedural"
      | "relationship"
      | "project"
      | "timeline"
      | "reflection"
    > = [
      "semantic",
      "episodic",
      "procedural",
      "relationship",
      "project",
      "timeline",
      "reflection",
    ];
    const memories: Record<string, unknown[]> = {};
    try {
      for (const type of allTypes) {
        const result = flux.runtime.memory.query({
          types: [type],
          sortBy: "recency",
          limit,
        });
        memories[type] = [...result.memories];
      }
    } catch (error) {
      console.error("[api] /memory/all query failed:", error);
      sendJson(res, 500, { error: "Memory query failed" });
      return;
    }
    // Also include chat history from session memory
    try {
      const chatHistory = await flux.session.memory.history();
      sendJson(res, 200, {
        memories,
        chatHistory,
        stats: flux.runtime.memory.getStats(),
      });
    } catch (error) {
      console.error("[api] /memory/all history failed:", error);
      sendJson(res, 200, {
        memories,
        chatHistory: [],
        stats: flux.runtime.memory.getStats(),
      });
    }
    return;
  }

  // ─── Episodic memories (for briefing) ──────────────────────────
  if (req.method === "GET" && req.url === "/memory/episodic") {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const maxAgeMs = parseInt(
      url.searchParams.get("maxAge") ?? String(24 * 60 * 60 * 1000),
      10,
    );
    const limit = parseInt(url.searchParams.get("limit") ?? "20", 10);
    const result = flux.runtime.memory.query({
      types: ["episodic"],
      maxAge: maxAgeMs,
      sortBy: "recency",
      limit,
    });
    sendJson(res, 200, {
      memories: result.memories,
      total: result.totalMatches,
    });
    return;
  }

  // ─── Timeline (from memory) ────────────────────────────────────
  if (req.method === "GET" && req.url === "/timeline") {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const limit = parseInt(url.searchParams.get("limit") ?? "30", 10);
    const timelineMems = flux.runtime.memory.getTimeline();
    sendJson(res, 200, { events: timelineMems.slice(0, limit) });
    return;
  }

  // ─── Habits ────────────────────────────────────────────────────
  if (req.method === "GET" && req.url === "/habits") {
    const habits = flux.runtime.habits.getAll();
    sendJson(res, 200, { habits });
    return;
  }

  // ─── Experiences ───────────────────────────────────────────────
  if (req.method === "GET" && req.url === "/experiences") {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const limit = parseInt(url.searchParams.get("limit") ?? "20", 10);
    const experiences = flux.runtime.experienceDb.getRecent(limit);
    sendJson(res, 200, { experiences });
    return;
  }

  // ─── Weather (free API, no key needed) ─────────────────────────
  if (req.method === "GET" && req.url?.startsWith("/weather")) {
    try {
      const urlObj = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      const city = urlObj.searchParams.get("city") || "auto:ip";
      const weatherUrl = `https://wttr.in/${encodeURIComponent(String(city))}?format=j1`;
      const resp = await fetch(weatherUrl, {
        headers: { "User-Agent": "FluxAssistant/1.0" },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) {
        sendJson(res, 200, {
          temp: null,
          condition: "Unable to fetch weather",
          city: String(city),
        });
        return;
      }
      const data = (await resp.json()) as any;
      const current = data?.current_condition?.[0];
      if (current) {
        const desc = (current.weatherDesc?.[0]?.value || "").toLowerCase();
        let conditionIcon = "☁️";
        if (desc.includes("sunny") || desc.includes("clear"))
          conditionIcon = "☀️";
        else if (desc.includes("partly")) conditionIcon = "⛅";
        else if (desc.includes("cloud") || desc.includes("overcast"))
          conditionIcon = "☁️";
        else if (desc.includes("rain") || desc.includes("drizzle"))
          conditionIcon = "🌧️";
        else if (desc.includes("thunder") || desc.includes("storm"))
          conditionIcon = "⛈️";
        else if (desc.includes("snow")) conditionIcon = "❄️";
        else if (desc.includes("fog") || desc.includes("mist"))
          conditionIcon = "🌫️";
        else if (desc.includes("wind")) conditionIcon = "💨";

        sendJson(res, 200, {
          temp: current.temp_C
            ? `${current.temp_C}°C`
            : current.temp_F
              ? `${current.temp_F}°F`
              : null,
          feelsLike: current.FeelsLikeC ? `${current.FeelsLikeC}°C` : null,
          condition: current.weatherDesc?.[0]?.value || "Unknown",
          conditionIcon,
          humidity: current.humidity ? `${current.humidity}%` : null,
          wind: current.windspeedKmph ? `${current.windspeedKmph} km/h` : null,
          city: data?.nearest_area?.[0]?.areaName?.[0]?.value || String(city),
        });
      } else {
        sendJson(res, 200, {
          temp: null,
          condition: "No data available",
          city: String(city),
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error("[weather] fetch failed:", reason);
      sendJson(res, 200, {
        temp: null,
        condition: "Weather service unavailable",
        city: "unknown",
        error: reason,
      });
    }
    return;
  }

  // ─── Agents (CRUD) ──────────────────────────────────────────────
  // GET /agents — list all agents
  if (req.method === "GET" && req.url === "/agents") {
    const agents = flux.runtime.getAgents().map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      role: a.role,
      domain: a.domain,
      status: a.status,
      capabilities: a.capabilities,
      createdAt: a.createdAt,
      lastUsedAt: a.lastUsedAt,
      tasksCompleted: a.tasksCompleted,
      successRate: a.successRate,
    }));
    sendJson(res, 200, { agents });
    return;
  }

  // POST /agents — create agent (from spec or LLM-generated)
  if (req.method === "POST" && req.url === "/agents") {
    try {
      const body = await parseBody(req);
      const data = JSON.parse(body.toString()) as {
        spec?: {
          name: string;
          description: string;
          role: string;
          domain: string;
          systemPrompt: string;
          capabilities: string[];
        };
        description?: string;
      };
      let spec: {
        name: string;
        description: string;
        role: string;
        domain: string;
        systemPrompt: string;
        capabilities: string[];
      };
      if (data.spec) {
        spec = data.spec;
      } else if (data.description) {
        spec = (await flux.runtime.generateAgentSpec(data.description)) as {
          name: string;
          description: string;
          role: string;
          domain: string;
          systemPrompt: string;
          capabilities: string[];
        };
      } else {
        sendJson(res, 400, { error: "Provide 'spec' or 'description'" });
        return;
      }
      const agent = await flux.runtime.createAgent(
        spec as Parameters<typeof flux.runtime.createAgent>[0],
      );
      sendJson(res, 201, {
        id: agent.id,
        name: agent.name,
        description: agent.description,
        role: agent.role,
        domain: agent.domain,
        status: agent.status,
        capabilities: agent.capabilities,
        createdAt: agent.createdAt,
      });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // PUT /agents/:id — update agent
  if (req.method === "PUT" && req.url?.startsWith("/agents/")) {
    const agentId = req.url.slice("/agents/".length);
    try {
      const body = await parseBody(req);
      const updates = JSON.parse(body.toString()) as Record<string, unknown>;
      const result = flux.runtime.updateAgent(
        agentId,
        updates as Parameters<typeof flux.runtime.updateAgent>[1],
      );
      if (!result) {
        sendJson(res, 404, { error: "Agent not found" });
        return;
      }
      sendJson(res, 200, {
        id: result.id,
        name: result.name,
        description: result.description,
        role: result.role,
        domain: result.domain,
        status: result.status,
        capabilities: result.capabilities,
      });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // DELETE /agents/:id — delete agent
  if (req.method === "DELETE" && req.url?.startsWith("/agents/")) {
    const agentId = req.url.slice("/agents/".length);
    const removed = flux.runtime.deleteAgent(agentId);
    if (!removed) {
      sendJson(res, 404, { error: "Agent not found" });
      return;
    }
    sendJson(res, 200, { deleted: true });
    return;
  }

  // POST /agents/:id/toggle — enable/disable agent
  if (
    req.method === "POST" &&
    req.url?.endsWith("/toggle") &&
    req.url?.startsWith("/agents/")
  ) {
    const agentId = req.url.slice("/agents/".length, -"/toggle".length);
    const result = flux.runtime.toggleAgent(agentId);
    if (!result) {
      sendJson(res, 404, { error: "Agent not found" });
      return;
    }
    sendJson(res, 200, {
      id: result.id,
      name: result.name,
      status: result.status,
    });
    return;
  }

  // POST /agents/generate — LLM generates agent spec from description
  if (req.method === "POST" && req.url === "/agents/generate") {
    try {
      const body = await parseBody(req);
      const { description } = JSON.parse(body.toString()) as {
        description: string;
      };
      if (!description) {
        sendJson(res, 400, { error: "Provide 'description'" });
        return;
      }
      const spec = await flux.runtime.generateAgentSpec(description);
      sendJson(res, 200, { spec });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // POST /orchestrate — orchestrate a complex goal
  if (req.method === "POST" && req.url === "/orchestrate") {
    try {
      const body = await parseBody(req);
      const { goal } = JSON.parse(body.toString()) as { goal: string };
      if (!goal) {
        sendJson(res, 400, { error: "Provide 'goal'" });
        return;
      }
      const result = await flux.runtime.orchestrate(goal);
      sendJson(res, 200, { result });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Projects ──────────────────────────────────────────────────
  if (req.method === "GET" && req.url === "/projects") {
    const projectMems = flux.runtime.memory.getProject();
    const projects = [
      {
        name: "Flux AI OS",
        description: "AI operating system with 6 architectural phases",
        status: "active",
        packages: 86,
        lastActivity: Date.now(),
      },
      ...projectMems.map((m) => ({
        name: m.projectName || "Unknown",
        description: m.content?.slice(0, 100) || "",
        status: "active" as const,
        packages: 0,
        lastActivity: m.timestamp,
      })),
    ];
    // Deduplicate by name
    const seen = new Set<string>();
    const unique = projects.filter((p) => {
      if (seen.has(p.name)) return false;
      seen.add(p.name);
      return true;
    });
    sendJson(res, 200, { projects: unique.slice(0, 10) });
    return;
  }

  // ─── Boot Briefing (full startup briefing with news) ──────────
  if (req.method === "GET" && req.url === "/boot/briefing") {
    try {
      const briefing = await flux.runtime.generateBootBriefing();
      sendJson(res, 200, briefing);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // ─── Session Summaries ───────────────────────────────────────
  if (req.method === "GET" && req.url === "/session-summaries") {
    const summaries = flux.runtime.getSessionSummaries();
    sendJson(res, 200, { summaries });
    return;
  }

  // ─── Briefing (yesterday's summary) ────────────────────────────
  if (req.method === "GET" && req.url === "/briefing") {
    const oneDayMs = 24 * 60 * 60 * 1000;
    const episodic = flux.runtime.memory.query({
      types: ["episodic"],
      maxAge: oneDayMs,
      sortBy: "recency",
      limit: 15,
    });
    const reflections = flux.runtime.memory.query({
      types: ["reflection"],
      maxAge: oneDayMs,
      sortBy: "recency",
      limit: 5,
    });
    const goals = flux.runtime.goalManager.getAll();
    const experiences = flux.runtime.experienceDb.getRecent(10);
    const stats = flux.runtime.memory.getStats();

    sendJson(res, 200, {
      episodic: episodic.memories,
      reflections: reflections.memories,
      goals,
      experiences,
      memoryStats: stats,
      uptime: Date.now() - flux.runtime.getState().uptime,
    });
    return;
  }

  // ─── Tier 3: Cross-Sensor Correlations ────────────────────────
  if (req.method === "GET" && req.url === "/correlations") {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const limit = parseInt(url.searchParams.get("limit") ?? "10", 10);
    const correlations = flux.runtime.getCorrelations(limit);
    sendJson(res, 200, { correlations });
    return;
  }

  // ─── Tier 3: Dismissal Stats ─────────────────────────────────
  if (req.method === "GET" && req.url === "/dismissals/stats") {
    const stats = flux.runtime.getDismissalStats();
    sendJson(res, 200, stats);
    return;
  }

  // ─── Tier 3: Record Dismissal ────────────────────────────────
  if (req.method === "POST" && req.url === "/dismissals") {
    try {
      const body = await parseBody(req);
      const { suggestionId, message } = JSON.parse(body.toString()) as {
        suggestionId?: string;
        message?: string;
      };
      if (!suggestionId) {
        sendJson(res, 400, { error: "suggestionId is required" });
        return;
      }
      flux.runtime.recordSuggestionDismissal(suggestionId, message ?? "");
      sendJson(res, 200, { recorded: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Tier 4: Automation Actions ──────────────────────────────
  if (req.method === "GET" && req.url === "/automation/actions") {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const limit = parseInt(url.searchParams.get("limit") ?? "10", 10);
    const actions = flux.runtime.getAutomationActions(limit);
    sendJson(res, 200, { actions });
    return;
  }

  if (req.method === "GET" && req.url === "/automation/patterns") {
    const patterns = flux.runtime.getAutomationPatterns();
    sendJson(res, 200, { patterns });
    return;
  }

  if (req.method === "POST" && req.url === "/automation/record-command") {
    try {
      const body = await parseBody(req);
      const { command, exitCode } = JSON.parse(body.toString()) as {
        command?: string;
        exitCode?: number;
      };
      if (!command) {
        sendJson(res, 400, { error: "command is required" });
        return;
      }
      flux.runtime.recordCommand(command, exitCode ?? 0);
      sendJson(res, 200, { recorded: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "POST" && req.url === "/automation/record-error") {
    try {
      const body = await parseBody(req);
      const { error: errorMsg, context } = JSON.parse(body.toString()) as {
        error?: string;
        context?: string;
      };
      if (!errorMsg) {
        sendJson(res, 400, { error: "error is required" });
        return;
      }
      flux.runtime.recordError(errorMsg, context ?? "");
      sendJson(res, 200, { recorded: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Behavior Learning & Activity Classification ────────────────
  if (req.method === "POST" && req.url === "/automation/observe") {
    try {
      const body = await parseBody(req);
      const data = JSON.parse(body.toString()) as {
        app?: string;
        title?: string;
        idleSeconds?: number;
        audioPlaying?: boolean;
        gitDirty?: boolean;
        dockerRunning?: number;
      };
      if (!data.app || !data.title) {
        sendJson(res, 400, { error: "app and title are required" });
        return;
      }
      const mode = automation.observe(data.app, data.title, {
        idleSeconds: data.idleSeconds,
        audioPlaying: data.audioPlaying,
        gitDirty: data.gitDirty,
        dockerRunning: data.dockerRunning,
      });
      sendJson(res, 200, { mode, state: automation.getState() });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/automation/state") {
    sendJson(res, 200, automation.getState());
    return;
  }

  if (req.method === "GET" && req.url === "/automation/patterns/learned") {
    sendJson(res, 200, { patterns: automation.getPatterns() });
    return;
  }

  if (req.method === "POST" && req.url === "/automation/discover-patterns") {
    const patterns = automation.discoverPatterns();
    sendJson(res, 200, { patterns });
    return;
  }

  if (req.method === "GET" && req.url === "/automation/profiles") {
    sendJson(res, 200, { profiles: automation.getProfiles() });
    return;
  }

  if (req.method === "GET" && req.url === "/automation/suggestions") {
    sendJson(res, 200, { suggestions: automation.getSuggestions() });
    return;
  }

  if (
    req.method === "POST" &&
    req.url?.startsWith("/automation/suggestions/") &&
    req.url?.endsWith("/accept")
  ) {
    const id = req.url.split("/suggestions/")[1]?.split("/")[0];
    if (id && automation.acceptSuggestion(id)) {
      sendJson(res, 200, { accepted: true });
    } else {
      sendJson(res, 404, { error: "Suggestion not found" });
    }
    return;
  }

  if (
    req.method === "POST" &&
    req.url?.startsWith("/automation/suggestions/") &&
    req.url?.endsWith("/reject")
  ) {
    const id = req.url.split("/suggestions/")[1]?.split("/")[0];
    if (id && automation.rejectSuggestion(id)) {
      sendJson(res, 200, { rejected: true });
    } else {
      sendJson(res, 404, { error: "Suggestion not found" });
    }
    return;
  }

  if (req.method === "GET" && req.url === "/automation/session") {
    const session = automation.getCurrentSession();
    sendJson(res, 200, { session });
    return;
  }

  if (req.method === "GET" && req.url === "/automation/smart-wake") {
    sendJson(res, 200, {
      suggestedApps: automation.getSmartWakeApps(),
      suggestedMode: automation.getSmartWakeMode(),
    });
    return;
  }

  if (req.method === "GET" && req.url === "/automation/stats") {
    sendJson(res, 200, {
      state: automation.getState(),
      storeStats: automation.store.getStats(),
    });
    return;
  }

  // ─── Lightweight Screen Context (no screenshots, <1ms) ───────
  if (req.method === "POST" && req.url === "/screen/context") {
    try {
      const body = await parseBody(req);
      const data = JSON.parse(body.toString()) as {
        app?: string;
        title?: string;
      };
      if (!data.app || !data.title) {
        sendJson(res, 400, { error: "app and title are required" });
        return;
      }
      const t0 = Date.now();
      const ctx = analyzeScreenContext(data.app, data.title);
      const elapsed = Date.now() - t0;

      // Also feed to automation engine for behavior learning
      automation.observe(data.app, data.title);

      sendJson(res, 200, { ...ctx, analysisTimeMs: elapsed });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  // ─── Screen Context from Window Tracker (auto-detect) ────────
  if (req.method === "GET" && req.url === "/screen/context") {
    try {
      let app = "unknown";
      let title = "";

      // Try to get window info from the runtime's internal state
      try {
        const state = (await flux.runtime.getStreamingSnapshot()) as Record<
          string,
          unknown
        >;
        const windowInfo = state.windowTracker as
          | { app?: string; title?: string }
          | undefined;
        if (windowInfo?.app) {
          app = windowInfo.app;
          title = windowInfo.title ?? "";
        }
      } catch {
        // Window tracker not available in snapshot, use defaults
      }

      const t0 = Date.now();
      const ctx = analyzeScreenContext(app, title);
      const elapsed = Date.now() - t0;

      automation.observe(app, title);

      sendJson(res, 200, { ...ctx, analysisTimeMs: elapsed });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error });
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`Flux API server running on http://localhost:${PORT}`);
  console.log(`Endpoints:`);
  console.log(`  POST /chat                - Send a message`);
  console.log(`  POST /chat/stream         - Send a message (SSE streaming)`);
  console.log(
    `  GET  /events              - SSE event stream (runtime events)`,
  );
  console.log(`  GET  /state               - One-shot state snapshot`);
  console.log(`  GET  /goals               - All goals`);
  console.log(`  GET  /agents              - Agent definitions`);
  console.log(`  GET  /projects            - Project data`);
  console.log(`  GET  /timeline            - Timeline events`);
  console.log(`  GET  /memory/stats        - Memory statistics`);
  console.log(`  GET  /memory/episodic     - Recent episodic memories`);
  console.log(`  GET  /habits              - Detected habits`);
  console.log(`  GET  /experiences         - Past experiences`);
  console.log(`  GET  /briefing            - Yesterday's summary`);
  console.log(`  GET  /weather             - Current weather (free API)`);
  console.log(`  POST /voice/transcribe    - Transcribe audio (base64 WAV)`);
  console.log(`  POST /voice/speak         - Text to speech (returns WAV)`);
  console.log(`  POST /attention/process   - Process an observation event`);
  console.log(`  GET  /attention/stats     - Get attention system stats`);
  console.log(`  GET  /cognitive/state     - Get cognitive system state`);
  console.log(
    `  POST /cognitive/observe   - Feed observation to cognitive system`,
  );
  console.log(
    `  POST /cognitive/message   - Feed user message to cognitive system`,
  );
  console.log(`  POST /cognitive/reason    - Force a reasoning cycle`);
  console.log(`  GET  /cognitive/goals     - Get current goals`);
  console.log(`  GET  /health              - Health check`);
  console.log(`  GET  /services            - List available services`);
  console.log(`  GET  /correlations        - Cross-sensor correlations`);
  console.log(`  GET  /dismissals/stats    - Suggestion dismissal stats`);
  console.log(`  POST /dismissals          - Record suggestion dismissal`);
  console.log(`  GET  /automation/actions   - Automation action suggestions`);
  console.log(`  GET  /automation/patterns  - Detected workflow patterns`);
  console.log(`  POST /automation/record-command - Record command execution`);
  console.log(`  POST /automation/record-error   - Record error for auto-fix`);
});
