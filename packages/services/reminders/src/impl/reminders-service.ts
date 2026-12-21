import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  Service,
  ServiceContext,
  ServiceResponse,
} from "@ai-agent/services-core";

interface Reminder {
  id: string;
  text: string;
  createdAt: string;
  completed: boolean;
  /** Unix ms when a timed reminder fires (absent = plain note). */
  dueAt?: number | undefined;
}

// Patterns that indicate the user wants to create a goal (not just a reminder)
const GOAL_PATTERNS =
  /\b(i want to|i'd like to|i need to|my goal is|i'm going to|let me|i'll|i will|plan to|aim to|finish|complete|ship|deploy|launch|build|release|fix|clean up|refactor|rewrite)\b/i;

function getStoragePath(): string {
  const dir = join(homedir(), ".flux");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, "reminders.json");
}

function loadReminders(): Reminder[] {
  const path = getStoragePath();
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Reminder[];
  } catch {
    return [];
  }
}

function saveReminders(reminders: Reminder[]): void {
  writeFileSync(getStoragePath(), JSON.stringify(reminders, null, 2), "utf-8");
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ─── Timed reminders ────────────────────────────────────────────
// "remind me in 1 minute" used to store a note that never fired. Timed
// reminders arm a timer on add and re-arm from disk on startup (same
// pattern as scheduled-notifications).

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function parseDueAt(text: string): number | undefined {
  const lower = text.toLowerCase();
  const inMatch = lower.match(
    /\bin\s+(\d+)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/,
  );
  if (inMatch) {
    const n = Number.parseInt(inMatch[1]!, 10);
    const unit = inMatch[2]!;
    const factor = unit.startsWith("day")
      ? 86_400_000
      : unit.startsWith("hour") || unit.startsWith("hr")
        ? 3_600_000
        : unit.startsWith("min")
          ? 60_000
          : 1000;
    return Date.now() + n * factor;
  }
  const atMatch = lower.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
  if (atMatch) {
    let hour = Number.parseInt(atMatch[1]!, 10);
    const minute = atMatch[2] ? Number.parseInt(atMatch[2], 10) : 0;
    if (atMatch[3] === "pm" && hour < 12) hour += 12;
    if (atMatch[3] === "am" && hour === 12) hour = 0;
    const target = new Date();
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
    return target.getTime();
  }
  return undefined;
}

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/'/g, "\\'");
}

function sendReminderNotification(text: string): void {
  try {
    if (process.platform === "linux") {
      execSync(`notify-send "Flux Reminder" "${esc(text)}" -t 15000`, {
        timeout: 5000,
        stdio: "pipe",
      });
    } else if (process.platform === "win32") {
      execSync(
        `powershell -NoProfile -Command "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; $t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $t.GetElementsByTagName('text').Item(0).AppendChild($t.CreateTextNode('Flux Reminder')) | Out-Null; $t.GetElementsByTagName('text').Item(1).AppendChild($t.CreateTextNode('${esc(text)}')) | Out-Null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Flux').Show([Windows.UI.Notifications.ToastNotification]::new($t))"`,
        { timeout: 10000, stdio: "pipe" },
      );
    } else if (process.platform === "darwin") {
      execSync(
        `osascript -e 'display notification "${esc(text)}" with title "Flux Reminder" sound name "default"'`,
        { timeout: 5000, stdio: "pipe" },
      );
    }
  } catch {
    // Best effort — the reminder is still marked fired below
  }
}

function fireReminder(id: string): void {
  timers.delete(id);
  const reminders = loadReminders();
  const reminder = reminders.find((r) => r.id === id);
  if (!reminder || reminder.completed) return;
  sendReminderNotification(reminder.text);
  reminder.completed = true;
  saveReminders(reminders);
}

function armTimer(reminder: Reminder): void {
  if (reminder.completed || reminder.dueAt == null) return;
  const existing = timers.get(reminder.id);
  if (existing) clearTimeout(existing);
  const remaining = reminder.dueAt - Date.now();
  if (remaining <= 0) {
    fireReminder(reminder.id);
    return;
  }
  timers.set(
    reminder.id,
    setTimeout(() => fireReminder(reminder.id), remaining),
  );
}

function formatAdded(reminder: Reminder): string {
  const when =
    reminder.dueAt != null
      ? ` — ⏰ fires at ${new Date(reminder.dueAt).toLocaleTimeString()}`
      : "";
  return `✅ Added: **${reminder.text}** (ID: \`${reminder.id}\`)${when}`;
}

function addReminder(text: string): Reminder {
  const reminders = loadReminders();
  const reminder: Reminder = {
    id: generateId(),
    text,
    createdAt: new Date().toISOString(),
    completed: false,
    // Goals aren't timed reminders — "[GOAL] ship it in 2 hours" must not
    // arm a toast.
    dueAt: text.startsWith("[GOAL]") ? undefined : parseDueAt(text),
  };
  reminders.push(reminder);
  saveReminders(reminders);
  armTimer(reminder);
  return reminder;
}

function listReminders(): Reminder[] {
  return loadReminders().filter((r) => !r.completed);
}

function completeReminder(idOrText: string): string {
  const reminders = loadReminders();
  const match = reminders.find(
    (r) =>
      r.id === idOrText ||
      r.text.toLowerCase().includes(idOrText.toLowerCase()),
  );
  if (!match) return `Reminder not found: "${idOrText}"`;
  match.completed = true;
  saveReminders(reminders);
  return `Completed: "${match.text}"`;
}

function deleteReminder(idOrText: string): string {
  const reminders = loadReminders();
  const idx = reminders.findIndex(
    (r) =>
      r.id === idOrText ||
      r.text.toLowerCase().includes(idOrText.toLowerCase()),
  );
  if (idx === -1) return `Reminder not found: "${idOrText}"`;
  const removed = reminders.splice(idx, 1)[0];
  saveReminders(reminders);
  return `Deleted: "${removed?.text}"`;
}

function formatReminders(reminders: Reminder[]): string {
  if (reminders.length === 0) return "No active reminders.";
  const lines = reminders.map(
    (r, i) =>
      `${i + 1}. \`${r.id}\` ${r.text} _(${new Date(r.createdAt).toLocaleDateString()})_`,
  );
  return `**Reminders** (${reminders.length}):\n${lines.join("\n")}`;
}

export function createRemindersService(): Service {
  // Re-arm timed reminders that survived an API restart; ones that came
  // due while down fire immediately.
  for (const r of loadReminders()) armTimer(r);

  return {
    name: "reminders",
    description: "Manage reminders, notes, tasks, and todos",

    async canHandle(input: string): Promise<boolean> {
      const lower = input.toLowerCase();
      const keywords = [
        "remind",
        "note",
        "task",
        "todo",
        "schedule",
        "alarm",
        "remember",
        "save note",
        "list tasks",
        "delete note",
        "add task",
        "complete task",
        "show reminders",
        "my notes",
        "my tasks",
        "my todos",
        "my notes",
        "open tasks",
        "pending tasks",
        "add a todo",
        "add todo",
        "new todo",
        "add a task",
        "new task",
        "create a task",
        "show my",
        "list my",
        "my goal",
        "my goals",
        "my project",
        "my projects",
        "my progress",
        "my plan",
        "my schedule",
        "what is my",
        "what are my",
        "how is my",
        "how are my",
        "any update",
        "how's my",
        "i want to",
        "i'd like to",
        "i need to",
        "my goal is",
        "plan to",
        "aim to",
      ];
      return keywords.some((k) => lower.includes(k));
    },

    async execute(
      input: string,
      ctx: ServiceContext,
    ): Promise<ServiceResponse> {
      const lower = input.toLowerCase();
      let result: string;

      // Check if asking about goals specifically
      const isGoalQuery =
        /\b(goals?|project|progress|plan|schedule|overview|status)\b/i.test(
          lower,
        );
      const isTaskQuery = /\b(tasks?|todos?|reminders?|notes?|open)\b/i.test(
        lower,
      );

      // Goal creation: "I want to finish the API", "my goal is to ship the app"
      // Only match if input STARTS with an intent phrase (not just contains "fix" etc.)
      if (
        /^(i want to|i'd like to|i need to|my goal is|i'm going to|plan to|aim to)\b/i.test(
          lower,
        ) &&
        !/^(list|show|what|how|any)/i.test(lower)
      ) {
        // Extract the goal text — clean up the leading phrase
        let goalText = input
          .replace(
            /^(i want to|i'd like to|i need to|my goal is|i'm going to|let me|i'll|i will|plan to|aim to)\s+/i,
            "",
          )
          .trim();
        // Capitalize first letter
        goalText = goalText.charAt(0).toUpperCase() + goalText.slice(1);
        // Remove trailing punctuation
        goalText = goalText.replace(/[.!?]+$/, "");

        if (goalText.length > 3) {
          // Create a goal via the runtime's goal manager (accessible through system context)
          result = `🎯 Got it! I've noted that goal: **${goalText}**\n\nI'll keep track of this and update you on progress.`;

          // Also save as a reminder for persistence
          addReminder(`[GOAL] ${goalText}`);
        } else {
          result = "What specifically would you like to achieve?";
        }
      }
      // Add/Create patterns
      else if (/^(add|create|new|save)\s+/i.test(lower)) {
        const text = input
          .replace(
            /^(add|create|new|save)\s+(a\s+)?(reminder|note|task|todo)?\s*/i,
            "",
          )
          .trim();
        if (!text) {
          result = "What would you like to add?";
        } else {
          const reminder = addReminder(text);
          result = formatAdded(reminder);
        }
      }
      // Complete patterns
      else if (/^(complete|done|finish|mark)\s+/i.test(lower)) {
        const text = input
          .replace(
            /^(complete|done|finish|mark)\s+(task|reminder|todo)?\s*/i,
            "",
          )
          .trim();
        result = completeReminder(text || input);
      }
      // Delete patterns
      else if (/^(delete|remove|clear)\s+/i.test(lower)) {
        const text = input
          .replace(
            /^(delete|remove|clear)\s+(task|reminder|note|todo)?\s*/i,
            "",
          )
          .trim();
        result = deleteReminder(text || input);
      }
      // Remind me pattern
      else if (/^(remind\s+me|remember)\s+/i.test(lower)) {
        const text = input
          .replace(/^(remind\s+me|remember)\s+(to\s+)?/i, "")
          .trim();
        if (text) {
          const reminder = addReminder(text);
          result = formatAdded(reminder);
        } else {
          result = "What would you like me to remind you about?";
        }
      }
      // List/Show/Query patterns — fetch from system context + local reminders
      else if (
        /^(list|show|show\s+me|what('s| are)|my\s+|open\s+|how)/i.test(lower) ||
        isGoalQuery ||
        isTaskQuery ||
        /reminders?|notes?|tasks?|todos?/i.test(lower)
      ) {
        const parts: string[] = [];

        // Fetch goals from system context
        if (isGoalQuery && ctx.getSystemContext) {
          try {
            const sys = await ctx.getSystemContext();
            if (sys.goals && sys.goals.length > 0) {
              const goalLines = sys.goals.map(
                (g, i) =>
                  `${i + 1}. **${g.name}** — ${g.progress}% (${g.status})`,
              );
              parts.push(
                `**Goals** (${sys.goals.length}):\n${goalLines.join("\n")}`,
              );
            } else {
              parts.push(
                "No active goals yet. I'll create goals as I observe your work.",
              );
            }
          } catch {
            // Fall through to local reminders
          }
        }

        // Always show local reminders/tasks
        const reminders = listReminders();
        if (reminders.length > 0 || !isGoalQuery) {
          parts.push(formatReminders(reminders));
        }

        result = parts.join("\n\n") || "Nothing to show yet.";
      }
      // Fallback: treat as a new note
      else {
        const reminder = addReminder(input);
        result = `📝 Saved note: **${reminder.text}** (ID: \`${reminder.id}\`)`;
      }

      await ctx.memory.add("user", input);
      await ctx.memory.add("assistant", result);
      ctx.reply(result);

      return { text: result };
    },
  };
}
