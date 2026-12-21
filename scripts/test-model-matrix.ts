/**
 * Flux LLM test matrix — compares local Ollama against the cloud providers
 * (Groq, Gemini) across the real user-facing surfaces of the runtime:
 * daily conversation, system status, project recall, web search, system
 * control, automations, coding and multi-agent orchestration.
 *
 * Everything is driven through the public HTTP API exactly the way the
 * desktop app drives it (POST /config → POST /chat | /orchestrate |
 * /cognitive/reason), so what is measured is the whole pipeline — intent
 * routing, service execution and the model — not just raw model output.
 *
 * Usage:
 *   npx tsx scripts/test-model-matrix.ts \
 *     --api http://localhost:3141 \
 *     --log /tmp/opencode/api.log \
 *     --out /tmp/opencode/llm-matrix
 *
 * Filters:
 *   --providers ollama,groq,gemini,auto
 *   --cases conversation,system-status,web-search
 *
 * Merge a filtered rerun into an existing report (replaces only the rows it
 * re-ran, so a broken provider can be retested without repeating the rest):
 *   npx tsx scripts/test-model-matrix.ts --providers ollama --merge
 *
 * The API must be running first:  cd apps/api && npx tsx src/index.ts
 *
 * Notes:
 * - Every prompt is deliberately longer than 100 characters: the runtime
 *   caches identical short (<100 char) inputs for 5 minutes, which would
 *   otherwise return the first provider's answer for every later provider.
 * - The API log is tailed by byte offset, so `--log` must point at the file
 *   the API writes to (the `[router] … → provider/model` lines are what
 *   attribute a reply to a model).
 * - The system-control case really changes the sink volume; the script
 *   restores it to 40% when it finishes.
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";

type CaseKind = "chat" | "orchestrate" | "reason";

interface MatrixCase {
  readonly id: string;
  readonly kind: CaseKind;
  readonly prompt: string;
  /** What a good answer looks like — printed with the transcript. */
  readonly expect: string;
  /** Optional side-effect probe run right after the request. */
  readonly verify?: () => string;
}

interface ProviderSpec {
  readonly id: string;
  readonly label: string;
  readonly config: Record<string, string>;
}

interface CaseResult {
  readonly provider: string;
  readonly providerLabel: string;
  readonly caseId: string;
  readonly ok: boolean;
  readonly attempts: number;
  readonly latencyMs: number;
  readonly reply: string;
  readonly routes: string[];
  readonly services: string[];
  readonly timing: string[];
  readonly verified?: string;
  readonly error?: string;
}

const argv = process.argv.slice(2);

function flagValue(name: string, fallback: string): string {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] !== undefined
    ? argv[index + 1]
    : fallback;
}

function flagList(name: string): string[] {
  return flagValue(name, "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const API = flagValue("--api", "http://localhost:3141").replace(/\/$/, "");
const LOG_PATH = flagValue("--log", "");
const OUT_BASE = flagValue("--out", "/tmp/opencode/llm-matrix");
const ONLY_PROVIDERS = flagList("--providers");
const ONLY_CASES = flagList("--cases");
const MERGE = argv.includes("--merge");
const VOLUME_RESTORE = "40%";

// ── Test matrix ──────────────────────────────────────────────────────────────

const CASES: readonly MatrixCase[] = [
  {
    id: "conversation",
    kind: "chat",
    prompt:
      "Hi Flux, good morning. I am about to start my work session for the day, so I just wanted to check in with you briefly and see how things are going on your end today.",
    expect: "Short friendly reply from the personality, no tool use.",
  },
  {
    id: "system-status",
    kind: "chat",
    prompt:
      "Looking at my current battery, CPU and memory usage, is now a good time to run a heavy build on this machine? Tell me what the system is doing and whether I should plug in first.",
    expect:
      "Reads live sensor context (battery/CPU/RAM) and reasons about it — an LLM judgement, not a canned value.",
  },
  {
    id: "projects",
    kind: "chat",
    prompt:
      "What projects do you know about from my stored context, and what would you suggest I tackle next in the top one? Give a short, concrete answer based only on what you can actually see.",
    expect:
      "Recalls project/session history from context and proposes a concrete next step.",
  },
  {
    id: "web-search",
    kind: "chat",
    prompt:
      "Please search the web for the latest stable release of the Vite build tool and tell me the exact version number you find there, plus which site it came from.",
    expect:
      "Routes to the search service and returns a real version number + source.",
  },
  {
    id: "system-control",
    kind: "chat",
    prompt:
      "Please set volume to 35 percent on the default output sink, then check it and tell me the new level so I know the change applied correctly.",
    expect:
      "Executes a real volume change via the system service and confirms the new level.",
    verify: () =>
      execSync("pactl get-sink-volume @DEFAULT_SINK@ | head -1", {
        encoding: "utf8",
      }).trim(),
  },
  {
    id: "automation",
    kind: "chat",
    prompt:
      "I keep running pnpm build and then pnpm test before every single commit. Please remember that sequence as a reusable workflow and tell me what you understood from it.",
    expect:
      "Acknowledges the workflow as an automation/chain and reflects the steps back.",
  },
  {
    id: "coding",
    kind: "chat",
    prompt:
      "Write a small TypeScript function called debounce that delays invoking a callback until after wait milliseconds have passed since the last call, and explain in one sentence how it works.",
    expect:
      "Correct, compilable TypeScript with clearTimeout/apply and a one-line explanation.",
  },
  {
    id: "agent",
    kind: "orchestrate",
    prompt:
      "Research what it takes to add a new LLM provider to Flux, split that work across the right specialists on the team, and report a concrete step-by-step plan I can execute today.",
    expect:
      "Multi-agent orchestration returns a decomposed plan with specialist ownership.",
  },
  {
    id: "cognition",
    kind: "reason",
    prompt: "",
    expect: "Background cognition produces thoughts + a recommended action.",
  },
];

const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "ollama",
    label: "Ollama (qwen2.5:3b, local)",
    config: { llmSource: "local", model: "qwen2.5:3b" },
  },
  {
    id: "groq",
    label: "Groq (openai/gpt-oss-120b)",
    config: { llmSource: "cloud", cloudModel: "groq:openai/gpt-oss-120b" },
  },
  {
    id: "gemini",
    label: "Gemini (gemini-3.5-flash)",
    config: { llmSource: "cloud", cloudModel: "gemini:gemini-3.5-flash" },
  },
  {
    id: "auto",
    label: "Auto (task table)",
    config: { llmSource: "auto" },
  },
];

// ── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function callApi(
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ status: number; data: Record<string, unknown>; ms: number }> {
  const started = Date.now();
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text.slice(0, 400) };
  }
  return { status: response.status, data, ms: Date.now() - started };
}

async function getConfig(): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}/config`, {
    signal: AbortSignal.timeout(15_000),
  });
  return (await response.json()) as Record<string, unknown>;
}

/** Tails the API log by byte offset so each request can be attributed. */
class LogTail {
  private offset = 0;

  constructor(private readonly path: string) {}

  slice(): string {
    if (this.path === "") return "";
    try {
      const stats = fs.statSync(this.path);
      if (stats.size < this.offset) this.offset = 0; // log rotated/truncated
      const length = stats.size - this.offset;
      if (length <= 0) return "";
      const fd = fs.openSync(this.path, "r");
      try {
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, this.offset);
        return buffer.toString("utf8");
      } finally {
        fs.closeSync(fd);
        this.offset = stats.size;
      }
    } catch {
      return "";
    }
  }
}

function excerpt(text: string, max = 110): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function cell(text: string): string {
  return excerpt(text, 90).replace(/\|/g, "\\|");
}

async function runCase(
  provider: ProviderSpec,
  testCase: MatrixCase,
  log: LogTail,
): Promise<CaseResult> {
  const path =
    testCase.kind === "chat"
      ? "/chat"
      : testCase.kind === "orchestrate"
        ? "/orchestrate"
        : "/cognitive/reason";
  const body =
    testCase.kind === "chat"
      ? { message: testCase.prompt }
      : testCase.kind === "orchestrate"
        ? { goal: testCase.prompt }
        : {};
  const timeoutMs = testCase.kind === "orchestrate" ? 300_000 : 180_000;

  log.slice(); // drop log lines produced before this request
  let attempts = 0;
  let lastError: string | undefined;
  let reply = "";
  let ok = false;
  let latencyMs = 0;

  while (attempts < 2) {
    attempts += 1;
    try {
      const result = await callApi(path, body, timeoutMs);
      latencyMs = result.ms;
      ok = result.status === 200;
      reply = String(
        result.data.reply ??
          result.data.result ??
          result.data.thoughts ??
          JSON.stringify(result.data),
      );
      if (ok) break;
      lastError = `HTTP ${result.status}: ${excerpt(String(result.data.error ?? reply), 200)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempts < 2) await sleep(20_000); // rate limits are 60s windows
  }

  await sleep(250); // let the API flush its log lines
  const lines = log
    .slice()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const verified = (() => {
    if (!testCase.verify || !ok) return undefined;
    try {
      return testCase.verify();
    } catch (error) {
      return `verify failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  })();

  return {
    provider: provider.id,
    providerLabel: provider.label,
    caseId: testCase.id,
    ok,
    attempts,
    latencyMs,
    reply,
    routes: lines.filter((line) => line.includes("[router]")),
    services: lines.filter((line) => line.includes("[route]")),
    timing: lines.filter((line) => line.includes("[timing]")),
    verified,
    error: ok ? undefined : lastError,
  };
}

/** Rows from a previous run, for `--merge` (replaces only re-run rows). */
function loadPreviousResults(): CaseResult[] {
  if (!MERGE) return [];
  try {
    const raw = fs.readFileSync(`${OUT_BASE}.json`, "utf8");
    const parsed = JSON.parse(raw) as { results?: CaseResult[] };
    return Array.isArray(parsed.results) ? parsed.results : [];
  } catch {
    return [];
  }
}

function mergeResults(
  previous: readonly CaseResult[],
  fresh: readonly CaseResult[],
): CaseResult[] {
  const rerun = new Set(
    fresh.map((result) => `${result.provider}/${result.caseId}`),
  );
  const kept = previous.filter(
    (result) => !rerun.has(`${result.provider}/${result.caseId}`),
  );
  return [...kept, ...fresh];
}

function writeReports(results: readonly CaseResult[]): string {
  const providers = PROVIDERS.filter((provider) =>
    results.some((result) => result.provider === provider.id),
  );
  const cases = CASES.filter((testCase) =>
    results.some((result) => result.caseId === testCase.id),
  );

  const lines: string[] = [];
  lines.push("# Flux LLM test matrix");
  lines.push("");
  lines.push(`- Generated: ${new Date().toISOString()}`);
  lines.push(`- API: ${API}`);
  lines.push(`- Log: ${LOG_PATH || "(not supplied — no router attribution)"}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`| Case | ${providers.map((p) => p.label).join(" | ")} |`);
  lines.push(`| --- | ${providers.map(() => "---").join(" | ")} |`);
  for (const testCase of cases) {
    const cells = providers.map((provider) => {
      const result = results.find(
        (item) => item.provider === provider.id && item.caseId === testCase.id,
      );
      if (!result) return "—";
      if (!result.ok) return `❌ ${cell(result.error ?? "failed")}`;
      const model = result.routes.at(-1)?.replace(/^\[router\]\s*/, "") ?? "";
      return `${result.latencyMs} ms${model ? `<br>${cell(model)}` : ""}<br>${cell(result.reply)}`;
    });
    lines.push(`| ${testCase.id} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("## Provider stats");
  lines.push("");
  lines.push("| Provider | OK | Avg latency | Models observed |");
  lines.push("| --- | --- | --- | --- |");
  for (const provider of providers) {
    const own = results.filter((result) => result.provider === provider.id);
    const done = own.filter((result) => result.ok);
    const avg = done.length
      ? `${Math.round(done.reduce((sum, r) => sum + r.latencyMs, 0) / done.length)} ms`
      : "—";
    const models = [
      ...new Set(
        done.flatMap((result) =>
          result.routes.map((line) => line.replace(/^\[router\]\s*/, "")),
        ),
      ),
    ];
    lines.push(
      `| ${provider.label} | ${done.length}/${own.length} | ${avg} | ${cell(models.join(", ")) || "—"} |`,
    );
  }
  lines.push("");
  lines.push("## Transcripts");
  lines.push("");
  for (const provider of providers) {
    lines.push(`### ${provider.label}`);
    lines.push("");
    for (const testCase of cases) {
      const result = results.find(
        (item) => item.provider === provider.id && item.caseId === testCase.id,
      );
      if (!result) continue;
      lines.push(
        `#### ${testCase.id} — ${result.ok ? `${result.latencyMs} ms` : "FAILED"}`,
      );
      lines.push("");
      lines.push(`- Expected: ${testCase.expect}`);
      if (result.services.length > 0)
        lines.push(`- Service: ${result.services.join(" ; ")}`);
      if (result.routes.length > 0)
        lines.push(`- Router: ${result.routes.join(" ; ")}`);
      if (result.timing.length > 0)
        lines.push(`- Timing: ${result.timing.join(" ; ")}`);
      if (result.verified !== undefined)
        lines.push(`- Side effect: ${result.verified}`);
      if (result.error) lines.push(`- Error: ${result.error}`);
      lines.push("");
      if (testCase.kind === "chat") lines.push(`> ${testCase.prompt}`);
      else if (testCase.kind === "orchestrate")
        lines.push(`> goal: ${testCase.prompt}`);
      lines.push("");
      lines.push("```");
      lines.push(result.reply || "(empty)");
      lines.push("```");
      lines.push("");
    }
  }

  const markdown = `${lines.join("\n")}\n`;
  fs.writeFileSync(`${OUT_BASE}.md`, markdown);
  fs.writeFileSync(
    `${OUT_BASE}.json`,
    `${JSON.stringify({ api: API, log: LOG_PATH, results }, null, 2)}\n`,
  );
  return markdown;
}

async function main(): Promise<void> {
  const health = await fetch(`${API}/health`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!health.ok)
    throw new Error(`API is not reachable at ${API} (status ${health.status})`);

  const originalConfig = await getConfig();
  const log = new LogTail(LOG_PATH);
  const providers = PROVIDERS.filter(
    (provider) =>
      ONLY_PROVIDERS.length === 0 || ONLY_PROVIDERS.includes(provider.id),
  );
  const cases = CASES.filter(
    (testCase) => ONLY_CASES.length === 0 || ONLY_CASES.includes(testCase.id),
  );

  console.log(`Flux LLM matrix → ${API}`);
  console.log(`providers: ${providers.map((p) => p.id).join(", ")}`);
  console.log(`cases:     ${cases.map((c) => c.id).join(", ")}`);
  console.log(
    `log:       ${LOG_PATH || "(none — router attribution disabled)"}`,
  );
  console.log("");

  for (const testCase of cases) {
    const tooShort = testCase.kind === "chat" && testCase.prompt.length < 100;
    if (tooShort) {
      throw new Error(
        `case "${testCase.id}" prompt is ${testCase.prompt.length} chars — ` +
          "the runtime caches inputs under 100 chars, which would poison the comparison",
      );
    }
  }

  const fresh: CaseResult[] = [];
  for (const provider of providers) {
    const applied = await callApi("/config", provider.config, 15_000);
    if (applied.status !== 200) {
      throw new Error(
        `failed to apply config for ${provider.id}: ${JSON.stringify(applied.data)}`,
      );
    }
    console.log(`\n── ${provider.label}  [${JSON.stringify(provider.config)}]`);
    await sleep(300);
    log.slice();

    for (const testCase of cases) {
      const result = await runCase(provider, testCase, log);
      fresh.push(result);
      const model = result.routes.at(-1)?.replace(/^\[router\]\s*/, "") ?? "";
      const status = result.ok ? `${result.latencyMs} ms` : "FAILED";
      console.log(
        `  ${testCase.id.padEnd(15)} ${status.padStart(9)}  ${model.padEnd(34)} ${excerpt(result.reply, 70)}`,
      );
      // Cloud free tiers meter tokens/requests per minute (Groq gpt-oss-120b:
      // 8000 TPM → a burst of full-context requests answers 413/429), so pace
      // the cases instead of hammering the window.
      await sleep(12_000);
      if (!result.ok)
        console.log(`      ↳ ${excerpt(result.error ?? "", 160)}`);
      await sleep(400);
    }
  }

  // Restore the caller's settings and the sink volume the control case moved.
  await callApi(
    "/config",
    {
      llmSource: originalConfig.llmSource ?? "auto",
      cloudModel: originalConfig.cloudModel ?? undefined,
      model: originalConfig.localModel ?? undefined,
    },
    15_000,
  );
  if (cases.some((testCase) => testCase.id === "system-control")) {
    try {
      execSync(`pactl set-sink-volume @DEFAULT_SINK@ ${VOLUME_RESTORE}`, {
        encoding: "utf8",
      });
      console.log(`\nvolume restored to ${VOLUME_RESTORE}`);
    } catch (error) {
      console.log(
        `\nvolume restore failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const results = mergeResults(loadPreviousResults(), fresh);
  writeReports(results);
  const failed = fresh.filter((result) => !result.ok);
  const reportNote =
    results.length > fresh.length
      ? ` — report now holds ${results.length} rows`
      : "";
  console.log(
    `\n${fresh.length - failed.length}/${fresh.length} cases succeeded${reportNote}`,
  );
  console.log(`report: ${OUT_BASE}.md  (+ .json)`);
  if (failed.length > 0) {
    console.log(
      `failed: ${failed.map((r) => `${r.provider}/${r.caseId}`).join(", ")}`,
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exitCode = 1;
});
