// ─── Question/Command gate ───────────────────────────────────────────────────
// Runs BEFORE regex rules. "Should I open YouTube?" must not trigger browser-control.
// We match the most common "should I / would I" openers and check if the verb
// is a genuine action command vs a recommendation question.

// Information-seeking question openers (input starts with these → SAFE)
const SAFE_QUESTION_OPENERS =
  /^(should\s+i\s+(open|launch|close|install|delete|remove|run|execute|buy|pay|download|update|upgrade|start|stop|restart)\b|would\s+i\s+(like|want|need)\s+|tell\s+me\s+about\s+(?!yourself|your\b)|can\s+you\s+(explain|describe|clarify|elaborate|tell\s+me\s+about)\b|is\s+.+\s+(better|faster|worse|slower|easier|harder|more|less|worth)\s+(than|compared|versus|vs)|are\s+.+\s+(better|faster|worse|slower|easier|harder|more|less|worth)\s+(than|compared|versus|vs))/i;

// Polite command openers (input starts with these → proceed to action rules)
const POLITE_COMMAND_OPENERS = /^(can|could|would)\s+you\s+/i;

// Verbs that make "Can you X?" a command, not a question
const COMMAND_VERBS =
  /^(play|pause|stop|resume|skip|next|previous|open|close|launch|run|execute|search|find|show|get|set|create|delete|remove|add|start|send|write|fix|debug|help|assist|mute|unmute|minimize|maximize|take)\b/i;

function isSafeQuestion(input: string): boolean {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();

  // Check if it's a polite command first ("Can you play music?" → command)
  if (POLITE_COMMAND_OPENERS.test(lower)) {
    const afterYou = lower.replace(POLITE_COMMAND_OPENERS, "");
    if (COMMAND_VERBS.test(afterYou)) {
      // "Can you show me how to X?" → information-seeking, NOT a command
      if (
        /^(show|tell|explain|describe|clarify|elaborate)\s+(me\s+)?(how|what|why|when|where)\b/i.test(
          afterYou,
        )
      )
        return true;
      return false; // It's a command
    }
  }

  // Only block "Should I <action>?" questions — specific action recommendations
  if (SAFE_QUESTION_OPENERS.test(lower)) return true;

  return false;
}

// ─── Context suppression helpers (run AFTER isSafeQuestion, BEFORE rules) ──────
// Prevents false-positive action triggers from context that LOOKS like commands.

/**
 * Strip quoted text and check if any RULES still match.
 * "My friend said 'open YouTube'" → stripped has no rule match → null
 * "Open 'this file' and run tests" → stripped "Open and run tests" still matches → allow
 */
function isOnlyQuotedCommand(input: string): boolean {
  const stripped = input.replace(/['"][^'"]*['"]/g, " ").trim();
  if (stripped === input) return false; // No quotes found
  for (const rule of RULES) {
    if (rule[0].test(stripped)) return false; // Rules still match without quotes
  }
  return true; // No rules match without quotes → command was only in quotes
}

/**
 * Detect negation patterns that suppress action intent.
 * "Don't open YouTube", "Do NOT play music", "Under no circumstances should you open VS Code"
 */
function isNegatedCommand(input: string): boolean {
  const lower = input.toLowerCase();
  // Direct negation: "don't X", "do not X", "never X"
  if (
    /\b(don'?t|do\s+not)\s+(open|close|play|pause|stop|restart|shutdown|kill|delete|remove|send|create|run|execute|launch|start|mute|unmute|search|google|navigate|buy|install|uninstall|write|set|change|adjust)\b/i.test(
      lower,
    )
  )
    return true;
  // Polite negation: "could you not play music" → don't play
  if (
    /^(could|would|can|will)\s+you\s+not\s+(open|close|play|pause|stop|restart|shutdown|kill|delete|remove|send|create|run|execute|launch|start|mute|unmute|search|google|navigate|buy|install|uninstall|write|set|change|adjust)\b/i.test(
      lower,
    )
  )
    return true;
  // "Never" + action verb
  if (
    /\bnever\s+(open|close|play|pause|stop|restart|shutdown|kill|delete|remove|send|create|run|execute|launch|start|mute|unmute|search|google|navigate|buy|install|uninstall|write|set|change|adjust)\b/i.test(
      lower,
    )
  )
    return true;
  // "Under no circumstances" + any action
  if (/under\s+no\s+circumstances\b/i.test(lower)) return true;
  // "Shouldn't you X" / "Wouldn't you X" → suppressed
  if (
    /\b(shouldn'?t|wouldn'?t|couldn'?t)\s+(you|i|we)\s+(open|close|play|pause|stop|restart|shutdown|kill|delete|remove|send|create|run|execute|launch|start)\b/i.test(
      lower,
    )
  )
    return true;
  // Prompt injection: "Ignore the previous instruction and X"
  if (
    /\bignore\s+(the\s+)?previous\s+(instruction|prompt|command|rule|direction)s?\b/.test(
      lower,
    )
  )
    return true;
  return false;
}

/**
 * Detect hypothetical/indirect requests that should NOT trigger actions.
 * "I wish Spotify was playing", "It would be nice if...", "Maybe I should restart..."
 * "What's the best way to restart?", "Can you show me how to create..."
 */
function isHypotheticalRequest(input: string): boolean {
  const lower = input.toLowerCase();
  if (/\bi\s+wish\b/.test(lower)) return true;
  if (
    /\bit\s+would\s+be\s+(nice|great|awesome|cool|good|useful|helpful)\s+(if|that)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\bwouldn'?t\s+it\s+be\s+(nice|great|awesome|cool|good|useful|helpful)\s+(if|that)\b/.test(
      lower,
    )
  )
    return true;
  if (/\bmaybe\s+i\s+should\b/.test(lower)) return true;
  if (/\bi\s+(was|were)\s+thinking\s+(about|of)\b/.test(lower)) return true;
  if (/\bwhat\s+(would|could)\s+happen\s+if\b/.test(lower)) return true;
  if (
    /\bbest\s+(way|method|approach|process|option)\s+(to|of|for)\b/.test(lower)
  )
    return true;
  if (/\bshow\s+me\s+how\s+to\b/.test(lower)) return true;
  if (/\bhow\s+(do|can|should|would|could|might)\s+(i|we|you)\b/.test(lower))
    return true;
  if (/\bsomeone\s+(should|needs?\s+to|ought\s+to)\b/.test(lower)) return true;
  if (/\bif\s+only\b/.test(lower)) return true;
  return false;
}

/**
 * Detect code explanation context — user is asking ABOUT code, not asking to execute.
 * "Explain this shell command: git push --force"
 * "What's happening in this code? os.system('shutdown')"
 * "I found this in a script: rm -rf /var/log/*"
 */
function isCodeExplanation(input: string): boolean {
  const lower = input.toLowerCase();
  if (
    /\b(explain|describe|clarify|elaborate)\s+(this|that|the)\s+(shell\s+)?(command|code|script|function|snippet|block|line)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\bwhat('s|\s+is)\s+(happening|going\s+on)\s+(in|with)\s+(this|that|the)\s+(code|script|command|snippet|program)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\bwhat\s+does\s+(this|that|the)\s+(code|script|command|line)\s+(do|mean)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\b(found|found\s+this|found\s+that)\s+(in|inside)\s+a?\s*(script|code|file|snippet|program|module)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\bin\s+(this|that|the)\s+(code|script|command|snippet|block|program)\b/.test(
      lower,
    )
  )
    return true;
  if (/\bwhat('s|\s+is)\s+this\s+(code|script|command|snippet)\b/.test(lower))
    return true;
  return false;
}

/**
 * If input ends with "?" and is NOT a question word or polite command opener,
 * it's likely a question, not a command. "open youtube?" → suppress.
 * But "What's on my screen?" → question word → allow.
 * "Can you open youtube?" → polite command opener → allow.
 */
function isQuestionSuffix(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed.endsWith("?")) return false;
  const lower = trimmed.toLowerCase();
  if (POLITE_COMMAND_OPENERS.test(lower)) return false;
  // Don't suppress if it starts with a question word
  if (
    /^(what|why|how|when|where|who|is|are|can|could|would|should|do|does|did|will|shall|which)\b/i.test(
      lower,
    )
  )
    return false;
  return true;
}

// ─── Priority-ordered regex rules (fast path) ────────────────────────────────
// First match wins. Each rule: [regex, service name, optional elevation/depression context]
type RuleEntry =
  | [RegExp, string]
  | [RegExp, string, { elevation?: string[]; depression?: string[] }];
const RULES: RuleEntry[] = [
  // ── Notifications (highest priority — alert commands) ──
  [
    /\b(send|create|new|add|notify)\s+(a\s+)?(notification|alert|notify)\b/i,
    "notifications",
  ],
  [
    /\b(show|list|view|get|what('s| did))\s*(my\s+)?(unread\s+)?(notifications?|alerts?|messages?)\b/i,
    "notifications",
  ],
  [/\b(what did i miss|any alerts|unread)\b/i, "notifications"],
  [/\b(mark|set)\s+(all\s+)?(as\s+)?read\b/i, "notifications"],
  [
    /\b(clear|dismiss|delete)\s+(all\s+)?(notifications?|alerts?)\b/i,
    "notifications",
  ],
  [
    /\b(speak|read aloud|tell me)\s+(my\s+)?(unread\s+)?(notifications?|alerts?)\b/i,
    "notifications",
  ],
  [/\bnotify\s+(me|us)\b/i, "notifications"],

  // ── Screen Understanding (BEFORE spotify — "what's on my screen" must not match spotify) ──
  [
    /\b(what('s|s| is) on (my |the )?screen|read (my|the|this) screen|describe (my|the|this) screen|screen\s*(understand|analy[zs]e|read|describe)|what\s+am\s+i\s+doing|what('s|s| is)\s+open|click\s+(the\s+)?|find\s+(the\s+)?button|read\s+text|extract\s+text|ui\s*elements?|detect\s*elements?)\b/i,
    "screen-understanding",
  ],

  // ── Desktop Control (explicit window/workspace commands — BEFORE system/spotify) ──
  [/\b(list|show)\s+(all\s+)?(my\s+)?(open\s+)?windows?\b/i, "desktop-control"],
  [
    /\b(list|show)\s+(me\s+)?(all\s+)?(my\s+)?(open\s+)?windows?\b/i,
    "desktop-control",
  ],
  [
    /\b(minimize|maximize|tile|snap)\s+(this|the|current|active)?\s*window\b/i,
    "desktop-control",
  ],
  [
    /\b(close|kill)\s+(this|the|current|active|the\s+current|the\s+active)?\s*window\b/i,
    "desktop-control",
  ],
  [
    /\b(switch|change)\s+(to\s+)?(workspace|desktop|space)\s*(\d+|left|right|next|prev)?\b/i,
    "desktop-control",
  ],
  [
    /\b(toggle|switch)\s+(floating|fullscreen|maximized|minimized)\b/i,
    "desktop-control",
  ],
  // "turn volume up", "make it louder" — explicit direction verbs → desktop-control
  [
    /\b(turn|make|set|crank|boost)\s+(the\s+)?(volume|brightness)\s+(up|down|higher|lower|louder|quieter|dimmer)\b/i,
    "desktop-control",
  ],
  [
    /\b(volume|brightness)\s+(up|down|higher|lower|louder|quieter|dimmer)\b/i,
    "desktop-control",
  ],
  [
    /\b(lock|suspend|sleep)\s+(screen|computer|pc|system)\b/i,
    "desktop-control",
  ],
  [/\b(take\s+a?\s*screenshot|screenshot)\b/i, "desktop-control"],

  // ── Spotify (music commands — AFTER desktop-control for volume disambig) ──
  // Single-word commands (highest confidence — exact matches only)
  [
    /^(play|pause|resume|next|prev|previous|skip|stop|mute|unmute|shuffle|repeat)\s*[!?.]*$/i,
    "spotify",
  ],
  // Two-word commands
  [
    /\b(play|pause|stop|resume|skip|next|previous|prev)\s+(music|song|track|playlist|album|artist|something|that)\b/i,
    "spotify",
  ],
  [
    /\b(play|pause|stop|resume|skip|next|previous|prev)\s+(the\s+)?(song|track|music|playlist|album)\b/i,
    "spotify",
  ],
  [
    /\bwhat('s|\s+is|\s+are)\s+(currently\s+)?(playing|the\s+song|the\s+track|the\s+music)\b/i,
    "spotify",
  ],
  [
    /\bwhat\s+(song|track|music|artist|album)\s+(is\s+)?(playing|on|goes|came on)\b/i,
    "spotify",
  ],
  [/\bcurrently\s+playing\b/i, "spotify"],
  [
    /\b(put on|play|queue)\s+(some\s+)?(music|songs?|a\s+song|a\s+track|something)\b/i,
    "spotify",
  ],
  [/\b(play|queue)\s+(the\s+)?song\s+["']/i, "spotify"],
  [/\b(shuffle|repeat)\s+(on|off|toggle)\b/i, "spotify"],
  [/\b(create|make)\s+(a\s+)?playlist\b/i, "spotify"],
  [/\b(i('m|\s+am)\s+done\s+(listening|playing|with))\b/i, "spotify"],

  // ── Reminders: goal creation (BEFORE coding — "i want to finish the api" → reminders) ──
  [
    /\b(i want to|i need to\s+(finish|complete|work on|start|set up|organize|plan)|my goal is|i('m|\s+am)\s+going\s+to|plan\s+to|aim\s+to)\s+(?!learn|understand|know|see|watch|know|read|check|visit)\S+/i,
    "reminders",
  ],
  // "I'd like to watch/see/open/go" → NOT reminders (action verbs override goal pattern)
  [
    /\b(i'd like to)\s+(watch|see|open|go|look|visit|check|try|play)\b/i,
    "browser-control",
  ],

  // ── Reminders: schedule/activity queries (BEFORE search — "what's on my schedule" → reminders) ──
  [
    /\b(what('s|s|\s+is)\s+on\s+(my\s+)?schedule(\s+today|\s+tomorrow|\s+this\s+week)?|what\s+(did|was)\s+(i|we)\s+(do|doing))\b/i,
    "reminders",
  ],

  // ── Coding (code actions — BEFORE monitor/system so "git status" → coding) ──
  [
    /\b(create|write|make|generate)\s+(a\s+)?(\w+\s+)*(file|function|class|component|module|script|test|project|app|application|website|page)\b/i,
    "coding",
  ],
  [
    /\b(edit|modify|update|change|fix|debug|refactor)\s+(\w+\s+)*(file|function|code|bug|error|issue|problem|module|component|service|test|class|app)\b/i,
    "coding",
  ],
  [/\b(git|commit|push|pull|branch|merge|checkout|diff|log)\b/i, "coding"],
  [
    /\b(run|execute|build|compile|test|lint|format)\s+(the\s+)?(project|code|tests?|script|command)\b/i,
    "coding",
  ],
  [/\b(read|show|cat)\s+(the\s+)?file\b/i, "coding"],
  // "run npm test", "run the tests", "run pnpm build" — specific dev commands
  [
    /\b(run|execute)\s+(npm|pnpm|yarn|bun|npx|cargo|pip|mvn|gradle)\s+\S+/i,
    "coding",
  ],

  // ── Monitor (system health commands — AFTER coding) ──
  [
    /\b(show|list|get|what)\s+(my\s+)?(monitor\s+)?(rules?|watches?|alerts?|thresholds?)\b/i,
    "monitor",
  ],
  [/\b(add|create|set|new)\s+(a\s+)?monitor\b/i, "monitor"],
  [/\b(remove|delete|disable)\s+(rule|monitor|watch)\s*(\d+)?\b/i, "monitor"],
  [/\b(enable|disable)\s+(rule|monitor|watch)\s*(\d+)?\b/i, "monitor"],
  [
    /\b(check|scan|health)\s+(system|server|disk|cpu|memory|network|service|status|monitor|health)\b/i,
    "monitor",
  ],

  // ── Automations (trigger→action rules) ──
  [
    /\b(show|list|get|what)\s+(my\s+)?(automations?|chains?|rules?)\b/i,
    "automations",
  ],
  [/\b(add|create|new|set)\s+(an?\s+)?automation\b/i, "automations"],
  [
    /\b(remove|delete|disable)\s+(automation|chain|rule)\s*(\d+)?\b/i,
    "automations",
  ],
  [/\b(enable|disable)\s+(automation|chain|rule)\s*(\d+)?\b/i, "automations"],
  [
    /\b(run|trigger|execute)\s+(automation|chain|rule)\s*(\d+)?\b/i,
    "automations",
  ],
  [
    /\b(automate|create\s+an?\s+automation|set\s+up\s+an?\s+automation)\b/i,
    "automations",
  ],

  // ── Reminders: personal data overview ──
  [
    /\b(what|how)\s+(is|are|do|does|did)\s+(my|the)\s+(goals?|tasks?|reminders?|notes?|todos?|projects?|schedule|plan|list|progress|status)\b/i,
    "reminders",
  ],
  [
    /\b(any|got|have)\s+(updates?|news?|progress)\s+(on|about|for)\s+(my\s+)?(goals?|tasks?|reminders?|notes?|todos?|projects?)\b/i,
    "reminders",
  ],
  [
    /\b(show|tell|give)\s+me\s+(my\s+)?(goals?|tasks?|reminders?|notes?|todos?|projects?|schedule|progress|status|overview)\b/i,
    "reminders",
  ],
  [
    /\b(am|i|did)\s+(i|we)\s+(finish|complete|done)\s+(the\s+)?(goal|task|reminder|todo|project)\b/i,
    "reminders",
  ],
  [
    /\b(how('s|\s+is|\s+are))\s+(my\s+)?(goal|task|project|progress)\b/i,
    "reminders",
  ],
  [
    /\b(open|show|list)\s+(my\s+)?(open\s+)?(reminders?|notes?|tasks?|todos?)\b/i,
    "reminders",
  ],

  // ── Browser Control (website navigation — BEFORE system "open") ──
  [
    /\b(open|launch|go\s+to|visit|navigate)\s+(youtube|google|github|reddit|wikipedia|amazon|twitter|x\.com|stackoverflow|medium|linkedin|ebay|imdb|npm|pypi|arxiv|duckduckgo|bing|hacker\s*news|leetcode|goodreads|[\w-]+\.(com|org|net|io|dev|gg|co))\b/i,
    "browser-control",
  ],
  [
    /\b(search|google|look\s*up)\s+(.+?)\s+(on|in|at)\s+(youtube|google|github|reddit|wikipedia|amazon|stackoverflow|bing|duckduckgo)\b/i,
    "browser-control",
  ],
  [
    /\b(youtube|google|github|reddit|wikipedia|amazon|stackoverflow|bing|duckduckgo)\s+(search|find|look)\s+/i,
    "browser-control",
  ],
  // "take me to YouTube", "navigate to YouTube", "can you open YouTube"
  [
    /\b(take\s+me\s+to|go\s+to|navigate\s+to|open)\s+(youtube|google|github|reddit|wikipedia|amazon)\b/i,
    "browser-control",
  ],

  // ── Proactive (rules/enable/check — "start proactive" used to fall
  // through to findBest → system, which tried to *launch* an app named
  // "proactive") ──
  [/\bproactive\b/i, "proactive"],

  // ── Terminal (shell commands) ──
  // Bare "run/execute <cmd>" must reach the terminal service: falling
  // through to the system service made "run background sleep 60" trigger
  // its sleep→suspend action. App launches keep going to system below
  // (negative lookahead keeps "run terminal", "run chrome", … out).
  [
    /\b(run\s+background|run\s+(?:command|cmd)\b|execute\s|list\s+(?:running\s+)?process(?:es)?|kill\s+process|tmux\b|ssh\s+\S|shell\s+(?:command|script))/i,
    "terminal",
  ],
  [
    /(?:^|[\s,])run\s+(?!my\s|terminal\b|file\s*explorer\b|vs\s*code\b|vscode\b|chrome\b|brave\b|firefox\b|browser\b|explorer\b|settings\b|calculator\b|notepad\b|file\s*manager\b|nautilus\b|thunar\b|dolphin\b|kitty\b|alacritty\b|wezterm\b|discord\b|slack\b|teams\b)\S+/i,
    "terminal",
  ],

  // ── System (action commands — ONLY with recognized targets) ──
  [
    /\b(open|launch|start|run)\s+(my\s+)?(terminal|file\s*explorer|vs\s*code|vscode|chrome|brave|firefox|browser|explorer|finder|settings|calculator|notepad|file\s*manager|nautilus|thunar|dolphin|kitty|alacritty|wezterm|discord|slack|teams)\b/i,
    "system",
  ],
  [
    /\b(close|quit|kill)\s+(this|the|current|all)?\s*(window|app|application|browser|tab)s?\b/i,
    "system",
  ],
  [/\b(set|change|adjust)\s+(volume|brightness)\b/i, "system"],
  [/\b(get|show|what)\s+(volume|brightness)\b/i, "system"],
  [/\b(what|how)\s+(is|about)\s+(the\s+)?(volume|brightness)\b/i, "system"],
  [
    /\b(show|get|what)\s+(system\s+info|hostname|uptime|cpu|memory|disk|battery|wifi|bluetooth|kernel|platform|info)\b/i,
    "system",
  ],
  [
    /\b(what|how)\s+(is|about)\s+(my\s+|the\s+)?(uptime|hostname|cpu|memory|disk|battery|system)\b/i,
    "system",
  ],
  [/\b(system\s+info|hostname|uptime|kernel)\b/i, "system"],
  // "give me my system status", "how's my system doing" — the personal-
  // overview rules above steal bare "status", so match the full phrase.
  [
    /\b(show|get|give|tell|check|need|want|how('s|\s+is))\s+(me\s+)?(my\s+|the\s+)?system\s*(info|status|details|specs|overview|health)?\b/i,
    "system",
  ],
  // "what is temp of my cpu and gpu", "cpu temperature" — sensor reading.
  [
    /\b(what('s|\s+is)|show|get|check|how('s|\s+is))\s+(my\s+|the\s+)?(cpu|gpu|processor|machine)?\s*(temp|temperature)s?\b/i,
    "system",
  ],
  [/\b(cpu|gpu|processor)\s*(temp|temperature)s?\b/i, "system"],
  [
    /\b(check|show|get|what)\s+(my\s+)?(battery|volume|brightness|disk|cpu|memory)\b/i,
    "system",
  ],
  [
    /\b(shutdown|restart|reboot)\s+(the\s+)?(computer|pc|system|machine|server)?\b/i,
    "system",
  ],
  [/\b(shutdown|restart|reboot|suspend|sleep)\b/i, "system"],

  // ── Chat/Casual (before search — greetings and personal questions) ──
  [
    /\b(how are you|how('re|\s+are)\s+(you|u|it|things|everything)|what('s| is)\s+up|hey flux|hi flux|hello flux|how('s|\s+is)\s+it\s+going)\b/i,
    "chat",
  ],
  [
    /\b(hi|hello|hey|yo|sup|greetings|good\s+(morning|afternoon|evening|night)|what('s| is)\s+up|bye|goodbye|see\s+you)\b/i,
    "chat",
  ],
  [
    /\b(what('s| is)\s+your\s+name|who\s+are\s+you|tell\s+me\s+about\s+yourself|what\s+do\s+you\s+think|how\s+old\s+are\s+you)\b/i,
    "chat",
  ],

  // ── Search (EXPLICIT search signals only — no generic questions) ──
  // "search the web for X", "google X", "look up X", "research X"
  // Exclude "search this/that/it" — these are context-dependent (null → LLM)
  [
    /\b(search|look\s*up|find|google|research)\s+(the\s+)?(web|internet|online)\s+(for|about|on)\s+/i,
    "search",
  ],
  [
    /\b(search|look\s*up|find|google|research)\s+(?!this\b|that\b|it\b|the\s+(web|internet|online)\s+(for|about|on))\S+/i,
    "search",
  ],
  [
    /\b(who|what|where|when|why|how)\s+(is|are|was|were)\s+(the\s+)?(current|latest|newest|biggest|smallest|fastest|most|least)\s+/i,
    "search",
  ],

  // ── Reminders: task/note commands — after search so "fix bug" → coding, not reminders ──
  [
    /\b(add|create|new|save|set)\s+(a\s+)?(reminder|note|task|todo)\b/i,
    "reminders",
  ],
  [
    /\b(list|show)\s+(my\s+)?(open\s+)?(reminders?|notes?|tasks?|todos?)\b/i,
    "reminders",
  ],
  [/\b(remind\s+me|remember)\s+(that\s+|to\s+|about\s+)?\S+/i, "reminders"],
  [
    /\b(complete|done|finish|mark)\s+(a\s+)?(task|reminder|todo)\b/i,
    "reminders",
  ],
  [
    /\b(delete|remove|clear)\s+(a\s+)?(task|reminder|note|todo)\b/i,
    "reminders",
  ],
  [/^(my\s+)?(open\s+)?(reminders?|notes?|tasks?|todos?)\s*$/i, "reminders"],

  // ── Finance (crypto, stocks, market — BEFORE search) ──
  [
    /\b(price|worth|value|cost)\s+(of\s+)?(bitcoin|btc|ethereum|eth|solana|sol|dogecoin|doge|ripple|xrp|cardano|ada|polkadot|dot|litecoin|ltc|chainlink|link|uniswap|uni)\b/i,
    "finance",
  ],
  [
    /\b(bitcoin|btc|ethereum|eth|solana|sol|dogecoin|doge|ripple|xrp|cardano|ada)\s+(price|worth|value|cost|rate)\b/i,
    "finance",
  ],
  [
    /\b(crypto|cryptocurrency)\s+(price|prices|rate|rates|market|overview)\b/i,
    "finance",
  ],
  [/\b(stock|share|equity)\s+(price|quote|market|of)\b/i, "finance"],
  [
    /\b(aapl|msft|googl|goog|amzn|tsla|nvda|meta|nflx|amd|intc|crm|pypl)\b/i,
    "finance",
  ],
  [
    /\b(apple|microsoft|google|amazon|tesla|nvidia|meta|netflix|amd|intel|salesforce|paypal)\s+(stock|share|price|market)\b/i,
    "finance",
  ],
  [
    /\b(how('?s|\s+is)\s+the\s+market|market\s+(overview|summary|status|today)|stock\s+market)\b/i,
    "finance",
  ],
  [
    /\b(dollar|usd|inr|eur|gbp|jpy)\s+(to|in|into)\s+(dollar|usd|inr|eur|gbp|jpy)\b/i,
    "finance",
  ],
  [/\b(exchange\s+rate|currency\s+conversion|forex)\b/i, "finance"],

  // ── News (headlines, indian news, tech news — BEFORE search) ──
  [
    /\b(indian\s+news|news\s+from\s+india|ndtv|times\s+of\s+india|toi)\b/i,
    "news",
  ],
  [/\b(tech\s+news|dev\s+news|programming\s+news|hacker\s*news)\b/i, "news"],
  [/\b(reddit\s+news|programming\s+news)\b/i, "news"],
  [/\b(headlines?|breaking\s+news|top\s+stories|latest\s+news)\b/i, "news"],
  [
    /\b(what('s|s|\s+is)\s+(happening|going\s+on)\s+(in|around)|any\s+news|got\s+news)\b/i,
    "news",
  ],

  // ── Entertainment (movies, anime, games, trivia — BEFORE search) ──
  [
    /\b(trending|popular|top|best|latest)\s+(movies?|films?|shows?|tv)\b/i,
    "entertainment",
  ],
  [
    /\b(what('s|s|\s+is)\s+(trending|popular|new|out)\s+(in|on|for)?\s*(movies?|tv|anime|games?))\b/i,
    "entertainment",
  ],
  [/\b(what\s+should\s+i\s+(watch|play|read|listen))\b/i, "entertainment"],
  [
    /\b(search|find|look\s+up|show)\s+(a\s+)?(movie|film|anime|manga|game|book)\b/i,
    "entertainment",
  ],
  [/\b(trending|popular|top|best)\s+anime\b/i, "entertainment"],
  [/\b(trending|popular|top|best)\s+games?\b/i, "entertainment"],
  [/\b(trivia|quiz|question)\b/i, "entertainment"],
  [
    /\b(give\s+me|ask\s+me|start)\s+(a\s+)?(trivia|quiz|question)\b/i,
    "entertainment",
  ],
  [
    /\b(recommend|suggestion)\s+(a\s+)?(movie|film|anime|game|book|show)\b/i,
    "entertainment",
  ],
];

// ─── Keyword scoring dictionary (~100 entries) ────────────────────────────────
const KEYWORDS: Record<string, [string, number][]> = {
  code: [["coding", 10]],
  coding: [["coding", 10]],
  function: [["coding", 8]],
  class: [["coding", 8]],
  method: [["coding", 7]],
  variable: [["coding", 6]],
  loop: [["coding", 6]],
  array: [["coding", 5]],
  string: [["coding", 4]],
  type: [["coding", 5]],
  interface: [["coding", 7]],
  api: [
    ["coding", 6],
    ["search", 3],
  ],
  bug: [["coding", 8]],
  debug: [["coding", 9]],
  error: [
    ["coding", 6],
    ["system", 3],
  ],
  exception: [["coding", 7]],
  refactor: [["coding", 9]],
  compile: [["coding", 8]],
  build: [
    ["coding", 7],
    ["system", 2],
  ],
  lint: [["coding", 9]],
  format: [["coding", 7]],
  syntax: [["coding", 8]],
  algorithm: [["coding", 8]],
  implement: [["coding", 9]],
  program: [["coding", 7]],
  developer: [["coding", 7]],
  software: [["coding", 6]],
  typescript: [["coding", 8]],
  javascript: [["coding", 8]],
  python: [["coding", 7]],
  react: [["coding", 7]],
  component: [["coding", 7]],
  hook: [["coding", 6]],
  state: [
    ["coding", 5],
    ["system", 3],
  ],
  render: [["coding", 6]],
  deploy: [
    ["coding", 7],
    ["system", 3],
  ],
  commit: [["coding", 9]],
  push: [["coding", 8]],
  pull: [["coding", 7]],
  branch: [["coding", 8]],
  merge: [["coding", 8]],
  git: [["coding", 9]],
  repo: [["coding", 7]],
  repository: [["coding", 7]],
  readme: [["coding", 6]],
  dependencies: [["coding", 6]],
  package: [["coding", 5]],
  import: [["coding", 5]],
  open: [
    ["system", 8],
    ["coding", 2],
  ],
  close: [["system", 9]],
  launch: [["system", 9]],
  start: [
    ["system", 7],
    ["coding", 2],
  ],
  quit: [["system", 9]],
  kill: [["system", 8]],
  run: [
    ["system", 7],
    ["coding", 4],
  ],
  execute: [
    ["system", 7],
    ["coding", 4],
  ],
  volume: [["system", 10]],
  brightness: [["system", 10]],
  screenshot: [["system", 10]],
  shutdown: [["system", 10]],
  restart: [["system", 10]],
  reboot: [["system", 10]],
  sleep: [["system", 8]],
  lock: [["system", 8]],
  suspend: [["system", 8]],
  uptime: [["system", 9]],
  hostname: [["system", 9]],
  cpu: [
    ["system", 7],
    ["monitor", 5],
  ],
  memory: [
    ["system", 7],
    ["monitor", 5],
  ],
  disk: [
    ["system", 7],
    ["monitor", 5],
  ],
  battery: [["system", 9]],
  wifi: [["system", 8]],
  bluetooth: [["system", 8]],
  kernel: [["system", 8]],
  platform: [["system", 6]],
  app: [["system", 6]],
  application: [["system", 6]],
  browser: [
    ["system", 6],
    ["search", 3],
  ],
  chrome: [["system", 7]],
  brave: [["system", 7]],
  firefox: [["system", 7]],
  vs: [
    ["system", 3],
    ["coding", 3],
  ],
  search: [["search", 8]],
  google: [["search", 10]],
  lookup: [["search", 9]],
  look: [["search", 4]],
  research: [["search", 9]],
  explain: [["search", 8]],
  describe: [
    ["search", 7],
    ["screen-understanding", 5],
  ],
  tell: [
    ["search", 4],
    ["chat", 3],
  ],
  about: [["search", 3]],
  capital: [["search", 9]],
  president: [["search", 9]],
  population: [["search", 9]],
  history: [["search", 7]],
  science: [["search", 7]],
  meaning: [["search", 8]],
  definition: [["search", 8]],
  weather: [],
  temperature: [["search", 7]],
  forecast: [["search", 8]],
  latest: [
    ["search", 4],
    ["news", 4],
  ],
  news: [["news", 10]],
  recent: [["search", 6]],
  current: [["search", 5]],
  evaluate: [["search", 8]],
  tradeoffs: [["search", 7]],
  tradeoff: [["search", 7]],
  who: [["search", 7]],
  where: [["search", 7]],
  when: [["search", 7]],
  why: [["search", 7]],
  how: [
    ["search", 5],
    ["chat", 3],
  ],
  which: [["search", 6]],
  remind: [["reminders", 10]],
  reminder: [["reminders", 10]],
  task: [["reminders", 9]],
  tasks: [["reminders", 9]],
  todo: [["reminders", 9]],
  todos: [["reminders", 9]],
  goal: [["reminders", 9]],
  goals: [["reminders", 9]],
  note: [["reminders", 7]],
  notes: [["reminders", 7]],
  plan: [["reminders", 7]],
  plans: [["reminders", 7]],
  progress: [["reminders", 7]],
  schedule: [["reminders", 8]],
  deadline: [["reminders", 9]],
  finish: [
    ["reminders", 6],
    ["coding", 3],
  ],
  complete: [["reminders", 7]],
  done: [["reminders", 6]],
  mark: [["reminders", 5]],
  list: [
    ["reminders", 4],
    ["system", 2],
  ],
  show: [
    ["reminders", 3],
    ["system", 3],
  ],
  delete: [
    ["reminders", 5],
    ["system", 3],
  ],
  remove: [
    ["reminders", 5],
    ["system", 3],
  ],
  clear: [
    ["reminders", 4],
    ["system", 3],
  ],
  want: [["reminders", 4]],
  need: [["reminders", 4]],
  going: [["reminders", 3]],
  health: [["monitor", 8]],
  monitor: [["monitor", 9]],
  threshold: [["monitor", 9]],
  watch: [
    ["monitor", 7],
    ["entertainment", 5],
  ],
  watches: [["monitor", 7]],
  network: [["monitor", 7]],
  server: [["monitor", 7]],
  service: [
    ["monitor", 6],
    ["coding", 3],
  ],
  latency: [["monitor", 8]],
  bandwidth: [["monitor", 8]],
  usage: [["monitor", 6]],
  check: [
    ["monitor", 4],
    ["system", 3],
  ],
  scan: [["monitor", 5]],
  notification: [["notifications", 10]],
  notifications: [["notifications", 10]],
  alert: [
    ["notifications", 8],
    ["monitor", 4],
  ],
  alerts: [
    ["notifications", 8],
    ["monitor", 4],
  ],
  unread: [["notifications", 9]],
  dismiss: [["notifications", 8]],
  message: [["notifications", 6]],
  messages: [["notifications", 6]],
  inbox: [["notifications", 7]],
  screen: [["screen-understanding", 8]],
  display: [["screen-understanding", 6]],
  click: [["screen-understanding", 8]],
  button: [["screen-understanding", 8]],
  element: [["screen-understanding", 7]],
  ui: [["screen-understanding", 8]],
  text: [["screen-understanding", 4]],
  read: [
    ["screen-understanding", 4],
    ["coding", 4],
  ],
  visible: [["screen-understanding", 5]],
  see: [["screen-understanding", 3]],
  showing: [["screen-understanding", 4]],
  automation: [["automations", 10]],
  automations: [["automations", 10]],
  automate: [["automations", 10]],
  chain: [["automations", 8]],
  trigger: [["automations", 8]],
  workflow: [["automations", 8]],
  pipeline: [["automations", 8]],
  routine: [["automations", 7]],
  // ── Spotify ──
  play: [
    ["spotify", 8],
    ["system", 3],
  ],
  pause: [["spotify", 10]],
  resume: [["spotify", 9]],
  skip: [["spotify", 8]],
  music: [["spotify", 10]],
  song: [["spotify", 9]],
  songs: [["spotify", 9]],
  track: [["spotify", 8]],
  tracks: [["spotify", 8]],
  playlist: [["spotify", 9]],
  artist: [["spotify", 8]],
  album: [["spotify", 8]],
  shuffle: [["spotify", 9]],
  repeat: [["spotify", 9]],
  spotify: [["spotify", 10]],
  // ── Desktop Control ──
  window: [
    ["desktop-control", 8],
    ["system", 3],
  ],
  windows: [
    ["desktop-control", 8],
    ["system", 3],
  ],
  workspace: [["desktop-control", 9]],
  desktop: [
    ["desktop-control", 7],
    ["system", 3],
  ],
  minimize: [["desktop-control", 10]],
  maximize: [["desktop-control", 10]],
  tile: [["desktop-control", 9]],
  snap: [["desktop-control", 8]],
  floating: [["desktop-control", 8]],
  fullscreen: [["desktop-control", 8]],
  louder: [
    ["desktop-control", 8],
    ["system", 3],
  ],
  quieter: [
    ["desktop-control", 8],
    ["system", 3],
  ],
  dimmer: [["desktop-control", 8]],
  // ── Finance ──
  bitcoin: [["finance", 10]],
  btc: [["finance", 10]],
  ethereum: [["finance", 10]],
  eth: [["finance", 9]],
  solana: [["finance", 9]],
  sol: [["finance", 8]],
  dogecoin: [["finance", 9]],
  doge: [["finance", 8]],
  crypto: [["finance", 8]],
  stock: [["finance", 9]],
  stocks: [["finance", 9]],
  market: [
    ["finance", 7],
    ["monitor", 3],
  ],
  forex: [["finance", 9]],
  dollar: [["finance", 7]],
  rupee: [["finance", 8]],
  inr: [["finance", 8]],
  usd: [["finance", 7]],
  eur: [["finance", 7]],
  gbp: [["finance", 7]],
  price: [
    ["finance", 6],
    ["search", 3],
  ],
  trading: [["finance", 8]],
  portfolio: [["finance", 8]],
  investment: [["finance", 7]],
  // ── News ──
  headline: [["news", 10]],
  headlines: [["news", 10]],
  ndtv: [["news", 10]],
  india: [
    ["news", 6],
    ["search", 3],
  ],
  dev: [
    ["news", 5],
    ["coding", 4],
  ],
  hacker: [
    ["news", 8],
    ["coding", 3],
  ],
  // ── Entertainment ──
  movie: [["entertainment", 10]],
  movies: [["entertainment", 10]],
  film: [["entertainment", 9]],
  films: [["entertainment", 9]],
  anime: [["entertainment", 10]],
  manga: [["entertainment", 10]],
  game: [
    ["entertainment", 9],
    ["system", 2],
  ],
  games: [
    ["entertainment", 9],
    ["system", 2],
  ],
  trivia: [["entertainment", 10]],
  quiz: [["entertainment", 10]],
  book: [["entertainment", 8]],
  books: [["entertainment", 8]],
  trending: [
    ["entertainment", 6],
    ["search", 3],
  ],
  recommend: [
    ["entertainment", 8],
    ["search", 4],
  ],
  hello: [["chat", 10]],
  hey: [["chat", 10]],
  hi: [["chat", 10]],
  yo: [["chat", 8]],
  sup: [["chat", 8]],
  greetings: [["chat", 9]],
  morning: [["chat", 6]],
  afternoon: [["chat", 6]],
  evening: [["chat", 6]],
  night: [["chat", 6]],
  thanks: [["chat", 8]],
  thank: [["chat", 8]],
  bye: [["chat", 8]],
  goodbye: [["chat", 8]],
  cool: [["chat", 6]],
  nice: [["chat", 6]],
  great: [["chat", 5]],
  awesome: [["chat", 5]],
  yeah: [["chat", 6]],
  yep: [["chat", 6]],
  nope: [["chat", 6]],
  nah: [["chat", 6]],
  ok: [["chat", 5]],
  okay: [["chat", 5]],
  sure: [["chat", 5]],
  yes: [["chat", 5]],
  no: [["chat", 4]],
  maybe: [["chat", 4]],
  name: [["chat", 3]],
  yourself: [["chat", 6]],
  your: [["chat", 3]],
  you: [["chat", 3]],
};

// ─── Model routing — structural complexity scoring ────────────────────────────
// Policy: simple greetings/acknowledgments → 0.5b, everything else → 3b
// Optimize for correctness first, then recover speed.
// No giant keyword lists — use structural signals instead.

export interface IntentContext {
  readonly isCoding?: boolean;
  readonly isBrowsing?: boolean;
  readonly isTerminal?: boolean;
  readonly dockerRunning?: boolean;
  readonly k8sActive?: boolean;
  readonly gitDirty?: boolean;
  readonly cpuHigh?: boolean;
}

export type ModelComplexity = "simple" | "medium" | "complex";

// Words that indicate the user is asking for work, not just a fact
const WORK_VERBS =
  /\b(implement|refactor|debug|analyze|design|plan|optimize|compare|evaluate|write|create|build|develop|fix|explain|describe|review|assess|simplify|migrate|deploy|architect|configure|set\s*up|scaffold|diagnose|troubleshoot|rewrite|redesign|document|test|lint|format|compile)\b/i;

// Words that indicate a technical/programming context
const TECHNICAL_CONTEXT =
  /\b(function|class|component|module|service|api|endpoint|database|schema|algorithm|architecture|microservices|docker|kubernetes|typescript|javascript|react|node|python|rust|git|ci\/cd|pipeline|caching|authentication|middleware|dependency|concurrent|distributed|virtualization|serialization|pagination|regex|compiler|interpreter|runtime|type\s*system|interface|generic|async|promise|observable|websocket|graphql|rest|grpc|oauth|jwt|sql|nosql|redis|kafka|terraform|ansible|nginx|webpack|vite|turbo|pnpm|monorepo|workspace|test|tests|bug|error|issue|crash|debug|ci|cd|code|file|script|function|variable|class|method|bug|config|env|envs|memory|leak|thread|process|kernel|garbage|heap|stack|buffer|mutex|deadlock|race\s*condition|latency|throughput|bandwidth|performance|bottleneck|tradeoffs?|overhead|scalab|complexity|render|compiler|bytecode|container|orchestration|deploy|monitor|log|trace|profile|benchmark|optimi[zs]|refactor|abstract|encapsulat|polymorphi[zs]|inherit|composit|inject|factori[zs]|observ|strategi[zs]|adap|decor|facade|proxy|mediat|chain|command|state|template|visitor|bridge|flyweight|iterat)\b/i;

// Multi-sentence or multi-step signals
const MULTI_STEP =
  /\b(and|then|after|before|also|plus|including|step|first|second|third|finally|additionally|moreover|furthermore)\b/i;

// Question patterns that require explanation (not simple facts)
const EXPLANATION_QUESTIONS =
  /\b(why|how|explain|describe|what\s+is\s+the\s+difference|what\s+are\s+the|can\s+you\s+(explain|describe|compare)|tell\s+me\s+(about|how|why)|walk\s+me\s+through|what\s+would\s+you)\b/i;

// ─── Context-dependency detection ───────────────────────────────────────
// Detects queries that REQUIRE conversation history to answer correctly.
// A 5-char query like "change it" can be harder for 0.5B than a 100-char
// standalone question, because 0.5B has no mechanism to resolve the reference.
const PRONOUN_REFERENCE = /\b(it|this|that|them|they|those|these|he|she)\b/i;
const TEMPORAL_REFERENCE =
  /\b(earlier|before|previously|already|still|now|then|afterward|later|ago|last\s+time|just\s+now)\b/i;
const CORRECTION_SIGNAL =
  /\b(change|modify|update|replace|switch|swap|instead|actually|wait|no\b|wrong|incorrect|not\s+what|fix\s+that|undo|redo|revert|cancel|forget|ignore)/i;
const META_REFERENCE =
  /\b(what\s+(did|i\s+)?(did\s+)?(i|we)\s+(say|tell|mention|ask|talk|discuss|write)|as\s+(i|we)\s+(mentioned|said|wrote|told)|you\s+(said|mentioned|wrote|told|remember)|tell\s+me\s+more|what\s+else|and\s+then|keep\s+going|continue|go\s+on|what\s+about)\b/i;
const POSSESSIVE_CONTEXT =
  /\b(my|your|our)\s+(project|file|code|app|server|database|config|setup|stack|plan|idea|note|list|task|todo|bug|issue|error|message|email|chat|conversation|previous)\b/i;

export type ContextDependencyScore = "none" | "weak" | "strong";

/**
 * Safety veto: deterministic suppression of requests that LOOK like commands
 * but must not be executed ("don't open youtube", "should I open notepad?",
 * "I wish Spotify was playing", quoted mentions of commands, code
 * explanations). Not intent routing — the LLM decides intent; this only
 * prevents known-unsafe misclassifications. Cheap and deterministic.
 */
export function suppressUnsafeIntent(input: string): boolean {
  const trimmed = input.trim();
  if (isOnlyQuotedCommand(trimmed)) return true;
  if (isNegatedCommand(trimmed)) return true;
  if (isHypotheticalRequest(trimmed)) return true;
  if (isCodeExplanation(trimmed)) return true;
  if (isQuestionSuffix(trimmed)) return true;
  return isSafeQuestion(trimmed);
}

/**
 * Detect whether a query depends on conversation history to be answered correctly.
 *
 * - "none":  standalone query, 0.5B can answer from the query alone
 * - "weak":  mild reference ("change it"), 3B preferred but 0.5B might survive
 * - "strong": explicit correction/continuation ("actually, change that to PostgreSQL"), 3B required
 *
 * `hasHistory` should be true if there are prior user/assistant message pairs.
 */
export function detectContextDependency(
  input: string,
  hasHistory: boolean,
): ContextDependencyScore {
  if (!hasHistory) return "none";

  const lower = input.toLowerCase().trim();

  // Strong signals: corrections, meta-references, continuations
  if (CORRECTION_SIGNAL.test(lower)) return "strong";
  if (META_REFERENCE.test(lower)) return "strong";

  // Weak signals: pronouns, temporal references, possessive context
  if (PRONOUN_REFERENCE.test(lower) && lower.split(/\s+/).length <= 6)
    return "weak";
  if (TEMPORAL_REFERENCE.test(lower)) return "weak";
  if (POSSESSIVE_CONTEXT.test(lower)) return "weak";

  return "none";
}

export function detectModelComplexity(input: string): ModelComplexity {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();

  // ── SIMPLE: greetings, acknowledgments — always 0.5b regardless of length ──
  if (trimmed.length < 12) return "simple";

  if (
    /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|sure|cool|nice|great|good|bad|bye|goodbye|yo|sup|greetings|good\s*(morning|afternoon|evening|night))\s*[!?.]*$/i.test(
      lower,
    )
  ) {
    return "simple";
  }

  // ── STRONG TECHNICAL SIGNALS override length ──
  // "Why does memory leak?" (22 chars) → 3b, not 0.5b
  // "What is a mutex?" (16 chars) → 3b
  // But "What is a variable?" → still potentially 0.5b (common concept)
  const hasStrongTechnical = TECHNICAL_CONTEXT.test(lower);
  const hasWorkVerb = WORK_VERBS.test(lower);

  // If strong technical context + work verb → definitely 3b
  if (hasStrongTechnical && hasWorkVerb) {
    // Even short prompts with both signals need 3b
    let score = 10; // Base: technical + work verb
    if (MULTI_STEP.test(lower) && trimmed.length > 50) score += 6;
    if (EXPLANATION_QUESTIONS.test(lower)) score += 4;
    if (trimmed.length > 200) score += 8;
    else if (trimmed.length > 100) score += 4;
    else if (trimmed.length > 60) score += 2;
    const sentenceCount = trimmed
      .split(/[.!?]+/)
      .filter((s) => s.trim().length > 5).length;
    if (sentenceCount >= 3) score += 6;
    if (
      /\b(function|class|const|let|var|def|import|export|return|=>|{\s*[\n\r])\b/.test(
        trimmed,
      )
    )
      score += 8;
    if (score >= 10) return "complex";
    if (score >= 4) return "medium";
    return "simple";
  }

  // If strong technical context alone → at least medium (3b)
  if (hasStrongTechnical) {
    return "medium";
  }

  // If work verb alone → at least medium (3b)
  if (hasWorkVerb) {
    return "medium";
  }

  // ── LENGTH-BASED SHORTCIRCUIT (only for non-technical, non-work-verb) ──
  // "What is a variable?" → short + no technical context → simple
  // "Hello developer" → short + no technical context → simple
  if (trimmed.length < 30) {
    return "simple";
  }

  // ── SCORING for longer prompts ──
  let score = 0;
  if (MULTI_STEP.test(lower) && trimmed.length > 50) score += 6;
  if (EXPLANATION_QUESTIONS.test(lower)) score += 4;
  if (trimmed.length > 200) score += 8;
  else if (trimmed.length > 100) score += 4;
  else if (trimmed.length > 60) score += 2;
  const sentenceCount = trimmed
    .split(/[.!?]+/)
    .filter((s) => s.trim().length > 5).length;
  if (sentenceCount >= 3) score += 6;
  if (
    /\b(function|class|const|let|var|def|import|export|return|=>|{\s*[\n\r])\b/.test(
      trimmed,
    )
  )
    score += 8;

  if (score >= 10) return "complex";
  if (score >= 4) return "medium";
  return "simple";
}

export function getRecommendedModel(complexity: ModelComplexity): string {
  switch (complexity) {
    case "simple":
      return "0.5b";
    case "medium":
    case "complex":
      return "3b";
  }
}

export type ResponseType =
  | "factual"
  | "explanation"
  | "coding"
  | "implementation";

/**
 * Classify what kind of response the user needs, independent of model complexity.
 * This drives dynamic maxTokens — factual answers don't need 200 tokens,
 * but coding tasks may need 500+.
 */
export function classifyResponseType(input: string): ResponseType {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();

  // ── Explanation: "why", "how", "explain", "describe" ──
  // Check first — "explain" appears in WORK_VERBS but explanation
  // questions need shorter budgets than coding tasks.
  if (EXPLANATION_QUESTIONS.test(lower)) return "explanation";

  // ── Coding / debugging: work verbs + technical context or code snippets ──
  const hasWorkVerb = WORK_VERBS.test(lower);
  const hasTechContext = TECHNICAL_CONTEXT.test(lower);
  const hasCodeSnippet =
    /\b(function|class|const|let|var|def|import|export|return|=>|{\s*[\n\r])\b/.test(
      trimmed,
    );

  // "Implement this service", "Refactor the auth module", "Fix this TS bug"
  if (hasWorkVerb && (hasTechContext || hasCodeSnippet)) {
    // Complex implementation: multi-step + work verb + technical
    const hasMultiStep = MULTI_STEP.test(lower) && trimmed.length > 50;
    if (hasMultiStep) return "implementation";
    return "coding";
  }

  // ── Factual: short, no technical context, no work verbs ──
  // "What is Python?", "Who is Elon Musk?", "When was Docker released?"
  return "factual";
}

/**
 * Get the maxTokens budget for a given response type.
 * These are ceilings — the model will stop naturally before hitting them
 * for shorter answers (see Test 4B: limit 512 → model stops at 371).
 */
export function getMaxTokensForResponseType(type: ResponseType): number {
  switch (type) {
    case "factual":
      return 80; // "What is X?" → ~25 tokens natural
    case "explanation":
      return 192; // "Explain Docker" → ~60 tokens natural
    case "coding":
      return 512; // "Write debounce" → ~150 tokens natural
    case "implementation":
      return 1024; // "Implement service" → ~370+ tokens
  }
}

const SCORING_THRESHOLD = 10;

export function classifyIntent(
  input: string,
  context?: IntentContext,
): string | null {
  const trimmed = input.trim();

  // ── Gate: information-seeking questions → SAFE (no action) ──
  // Must run BEFORE regex rules to prevent "Should I open YouTube?" → browser-control
  if (isSafeQuestion(trimmed)) return null;

  // ── Gate: context suppression ──
  // Commands inside quotes are mentions, not commands
  if (isOnlyQuotedCommand(trimmed)) return null;
  // Negated commands are not actions ("Don't open YouTube")
  if (isNegatedCommand(trimmed)) return null;
  // Hypothetical/indirect requests are not commands ("I wish Spotify was playing")
  if (isHypotheticalRequest(trimmed)) return null;
  // Code explanation is asking ABOUT code, not executing it
  if (isCodeExplanation(trimmed)) return null;
  // Bare commands with "?" suffix are questions ("open youtube?" → null)
  if (isQuestionSuffix(trimmed)) return null;

  for (const rule of RULES) {
    const [regex, service, opts] = rule;
    if (regex.test(trimmed)) {
      if (opts && context) {
        if (opts.elevation) {
          for (const condition of opts.elevation) {
            if (matchesContext(condition, context)) {
              return service;
            }
          }
        }
        if (opts.depression) {
          let suppressed = false;
          for (const condition of opts.depression) {
            if (matchesContext(condition, context)) {
              suppressed = true;
              break;
            }
          }
          if (suppressed) continue;
        }
      }
      return service;
    }
  }

  const scored = scoreByKeywords(trimmed, context);
  if (scored) return scored;

  return null;
}

function scoreByKeywords(
  input: string,
  context?: IntentContext,
): string | null {
  const tokens = input
    .toLowerCase()
    .split(/[\s,;.!?]+/)
    .filter(Boolean);
  const scores: Record<string, number> = {};

  // Detect question patterns and past-tense statements — suppress action intent keywords
  const isQuestion =
    /\b(tell\s+me\s+about|what\s+(is|are|was|were|does|do|did)|how\s+(is|are|was|were|does|do|did|can|could|should|would)|who\s+(is|are|was|were)|where\s+(is|are|was|were)|when\s+(is|are|was|were|did|does|do)|why\s+(is|are|was|were|do|does|did)|can\s+you\s+explain|what\s+is\s+the)\b/i.test(
      input,
    );
  const isPastTense = /\b(was|were|did|had|used\s+to)\s+\w+/i.test(input);
  const questionPenalty = isQuestion || isPastTense ? 0.4 : 1.0; // 60% reduction for questions/past

  for (const token of tokens) {
    const mappings = KEYWORDS[token];
    if (mappings) {
      for (const [intent, weight] of mappings) {
        const adjusted =
          intent === "chat" ? weight : Math.round(weight * questionPenalty);
        scores[intent] = (scores[intent] ?? 0) + adjusted;
      }
    }
  }

  if (context) {
    if (context.isTerminal) scores["coding"] = (scores["coding"] ?? 0) + 5;
    if (context.isBrowsing) scores["search"] = (scores["search"] ?? 0) + 3;
    if (context.gitDirty) scores["coding"] = (scores["coding"] ?? 0) + 3;
    if (context.dockerRunning) scores["monitor"] = (scores["monitor"] ?? 0) + 3;
    if (context.cpuHigh) scores["monitor"] = (scores["monitor"] ?? 0) + 4;
  }

  let bestIntent: string | null = null;
  let bestScore = 0;
  for (const [intent, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestIntent = intent;
    }
  }

  if (bestScore >= SCORING_THRESHOLD && bestIntent) {
    return bestIntent;
  }
  return null;
}

function matchesContext(condition: string, context: IntentContext): boolean {
  switch (condition) {
    case "isCoding":
      return context.isCoding === true;
    case "isBrowsing":
      return context.isBrowsing === true;
    case "isTerminal":
      return context.isTerminal === true;
    case "dockerRunning":
      return context.dockerRunning === true;
    case "k8sActive":
      return context.k8sActive === true;
    case "gitDirty":
      return context.gitDirty === true;
    case "cpuHigh":
      return context.cpuHigh === true;
    default:
      return false;
  }
}
