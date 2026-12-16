/**
 * Inference tasks describe *what kind of thinking* a request needs, not which
 * model should serve it. The routing layer maps a task to one or more
 * provider/model targets (and their fallbacks).
 */
export type InferenceTask =
  | "conversation"
  | "smalltalk"
  | "intent"
  | "complex"
  | "coding"
  | "background"
  | "private"
  | "vision"
  | "offline";

export const INFERENCE_TASKS: readonly InferenceTask[] = [
  "conversation",
  "smalltalk",
  "intent",
  "complex",
  "coding",
  "background",
  "private",
  "vision",
  "offline",
];

export function isInferenceTask(value: unknown): value is InferenceTask {
  return (
    typeof value === "string" &&
    (INFERENCE_TASKS as readonly string[]).includes(value)
  );
}

const SMALLTALK =
  /^(hi|hello|hey|yo|sup|thanks|thank\s+you|ok|okay|yes|no|sure|cool|nice|great|good|bad|bye|goodbye|greetings|good\s*(morning|afternoon|evening|night))\s*[!?.]*$/i;

const CODING =
  /\b(code|coding|function|class|method|variable|interface|typescript|javascript|python|rust|react|node|api|endpoint|bug|debug|refactor|compile|build|lint|format|syntax|algorithm|implement|software|developer|deploy|git|commit|push|pull|branch|merge|repo|repository|test|tests|component|module|service|database|schema|sql|docker|kubernetes)\b/i;

const WORK_VERB =
  /\b(implement|refactor|debug|analyze|design|plan|optimize|compare|evaluate|write|create|build|develop|fix|explain|describe|review|assess|simplify|migrate|deploy|architect|configure|set\s*up|scaffold|diagnose|troubleshoot|rewrite|redesign|document|test|lint|format|compile)\b/i;

const MULTI_STEP =
  /\b(then|after|before|also|plus|including|step|first|second|third|finally|additionally|moreover|furthermore)\b/i;

/**
 * Deterministic, dependency-free task classifier. This runs on every turn and
 * must stay cheap — it only gets consulted when no explicit task is supplied.
 *
 * The orchestration/LLM intent classifier remains the source of truth for
 * *service* routing; this only decides *which model tier* should answer.
 */
export function classifyInferenceTask(input: string): InferenceTask {
  const trimmed = input.trim();
  if (trimmed.length === 0) return "conversation";

  if (SMALLTALK.test(trimmed)) return "smalltalk";

  const lower = trimmed.toLowerCase();

  // Code snippets and programming vocabulary always warrant the coding tier.
  if (CODING.test(lower)) return "coding";

  // Long, multi-step, explanatory, or work-verb prompts need the complex tier.
  const sentences = trimmed.split(/[.!?]+/).filter((s) => s.trim().length > 5);
  if (
    trimmed.length > 220 ||
    sentences.length >= 3 ||
    (WORK_VERB.test(lower) && MULTI_STEP.test(lower)) ||
    (WORK_VERB.test(lower) && trimmed.length > 120)
  ) {
    return "complex";
  }

  return "conversation";
}
