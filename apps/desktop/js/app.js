// ═══════════════════════════════════════════════════════════════
// FLUX APP — Main entry point, mode switching, voice, command palette
// ═══════════════════════════════════════════════════════════════

import { startGraph, startParticles, stopGraph, stopParticles, updateGraphFromThoughts } from "./animations.js";
import * as UI from "./components.js";
import { on, startDataEngine, state, fetchInitialState, fetchStartupData, startWeatherPolling, logActivity, setSystemStatus } from "./data.js";

const API = "http://localhost:3141";

// ─── Tauri IPC Helper ───

async function invokeTauri(cmd, args = {}) {
  if (!window.__TAURI_INTERNALS__) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke(cmd, args);
  } catch (e) {
    console.warn(`[Flux] Tauri invoke failed for ${cmd}:`, e);
    return null;
  }
}

// ─── Mode Switching ───

const modes = {
  boot: document.getElementById("mode-boot"),
  dormant: document.getElementById("mode-dormant"),
  hud: document.getElementById("mode-hud"),
  dashboard: document.getElementById("mode-dashboard"),
};

let currentOrbState = "idle"; // idle | listening | processing

function setMode(mode) {
  state.mode = mode;
  Object.entries(modes).forEach(([key, el]) => {
    if (!el) return;
    if (key === mode) {
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  });

  if (mode === "dashboard") {
    fetchInitialState();
    UI.renderSensorsDetail(state.sensors);
    UI.renderMemoryPage();
    fetchInitialGraphData();
  } else {
    stopGraph();
  }

  // The HUD and dashboard paint an opaque background over the particle
  // canvas, so keep that 60fps fullscreen loop paused there. It only shows
  // through in dormant mode.
  if (mode === "dormant") {
    startParticles();
  } else {
    stopParticles();
  }

  resizeWindow(mode);
}

const processingTexts = [
  "Thinking", "Processing", "Analyzing", "Computing", "Reasoning",
  "Synthesizing", "Connecting", "Exploring", "Evaluating", "Calculating",
  "Mapping", "Linking", "Inferring", "Detecting", "Resolving"
];
let processingTextTimer = null;
let currentProcessingText = "";

function setOrbState(orbState) {
  currentOrbState = orbState;
  const hudOrb = document.getElementById("hud-orb");
  const statusLabel = document.getElementById("hud-orb-status");
  const orbLabel = document.getElementById("orb-label");
  if (!hudOrb) return;

  hudOrb.classList.remove("idle", "listening", "processing", "speaking", "error");
  hudOrb.classList.add(orbState);

  if (statusLabel) {
    const labels = {
      idle: "Idle",
      listening: "Listening...",
      processing: "Thinking...",
      speaking: "Speaking...",
      error: "Error"
    };
    statusLabel.textContent = labels[orbState] || "Idle";
  }

  if (orbLabel) {
    if (orbState === "listening") {
      orbLabel.textContent = "Hi";
      orbLabel.style.fontSize = "8px";
      orbLabel.style.opacity = "0.9";
    } else if (orbState === "processing") {
      currentProcessingText = processingTexts[Math.floor(Math.random() * processingTexts.length)];
      orbLabel.textContent = currentProcessingText;
      orbLabel.style.fontSize = "7px";
      orbLabel.style.opacity = "0.85";
      // Cycle through random texts
      if (processingTextTimer) clearInterval(processingTextTimer);
      processingTextTimer = setInterval(() => {
        let next;
        do { next = processingTexts[Math.floor(Math.random() * processingTexts.length)]; }
        while (next === currentProcessingText && processingTexts.length > 1);
        currentProcessingText = next;
        orbLabel.textContent = currentProcessingText;
      }, 2500);
    } else if (orbState === "speaking") {
      orbLabel.textContent = "Speaking";
      orbLabel.style.fontSize = "7px";
      orbLabel.style.opacity = "0.85";
      if (processingTextTimer) { clearInterval(processingTextTimer); processingTextTimer = null; }
    } else {
      orbLabel.textContent = "";
      orbLabel.style.opacity = "0";
      if (processingTextTimer) { clearInterval(processingTextTimer); processingTextTimer = null; }
    }
  }
}

// Skip redundant window round-trips: setMode can fire repeatedly for the
// same mode, and each setSize/center is a IPC + WM negotiation.
let lastResizedMode = null;

async function resizeWindow(mode) {
  if (!window.__TAURI_INTERNALS__) {
    console.log("[Flux] Not in Tauri, skipping resize");
    return;
  }
  if (lastResizedMode === mode) return;
  lastResizedMode = mode;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    const SIZES = {
      boot: { width: 480, height: 720 },
      dormant: { width: 140, height: 140 },
      // Fill the screen rather than assuming 1920x1080 — a window larger
      // than the display gets clipped and is impossible to reach.
      hud: {
        width: window.screen.availWidth || 1920,
        height: window.screen.availHeight || 1080,
      },
      dashboard: {
        width: window.screen.availWidth || 1920,
        height: window.screen.availHeight || 1080,
      },
    };
    const s = SIZES[mode] || SIZES.dormant;

    console.log(`[Flux] Resizing window to ${s.width}x${s.height} for mode: ${mode}`);
    await win.setSize({ width: s.width, height: s.height });

    if (mode === "dormant") {
      await win.setAlwaysOnTop(true);
      await win.center();
    } else {
      await win.setAlwaysOnTop(false);
      await win.center();
    }
  } catch (e) {
    console.error("[Flux] Failed to resize window:", e);
  }
}

// ─── Window Dragging (frameless window) ───

// Tracks whether the most recent press turned into a real drag. Used to
// suppress the orb's click-to-expand after the user drags the orb.
let lastPressDragged = false;

function initDrag() {
  let isDragging = false;
  let startX, startY;

  function onMouseDown(e) {
    if (
      e.target.closest(
        "button, input, textarea, .action-btn, .tab, .palette-item",
      )
    )
      return;
    lastPressDragged = false;
    isDragging = true;
    startX = e.screenX;
    startY = e.screenY;
    document.body.style.userSelect = "none";
  }

  async function onMouseMove(e) {
    if (!isDragging || !window.__TAURI_INTERNALS__) return;
    const dx = e.screenX - startX;
    const dy = e.screenY - startY;
    if (!lastPressDragged && Math.abs(dx) + Math.abs(dy) > 5) {
      lastPressDragged = true;
    }
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const pos = await win.outerPosition();
      await win.setPosition({ x: pos.x + dx, y: pos.y + dy });
      startX = e.screenX;
      startY = e.screenY;
    } catch {}
  }

  function onMouseUp() {
    isDragging = false;
    document.body.style.userSelect = "";
    // Reset after the click event has been dispatched
    setTimeout(() => {
      lastPressDragged = false;
    }, 0);
  }

  document.addEventListener("mousedown", onMouseDown);
  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp);
}

// ─── Settings Helpers ───

function getAutoSpeak() {
  return localStorage.getItem("flux-auto-speak") === "true";
}

function setAutoSpeak(val) {
  localStorage.setItem("flux-auto-speak", String(val));
  updateAutoSpeakUI();
}

function updateAutoSpeakUI() {
  const btn = document.getElementById("auto-speak-toggle");
  if (btn) {
    const on = getAutoSpeak();
    btn.classList.toggle("active", on);
    btn.title = on ? "Auto-speak: ON" : "Auto-speak: OFF";
    btn.textContent = on ? "\u{1F50A}" : "\u{1F507}";
  }
}

// ─── Voice (Push-to-Talk) ───

let isRecording = false;
let mediaRecorder = null;
let audioChunks = [];

async function toggleVoice() {
  if (isRecording) {
    await stopVoice();
  } else {
    await startVoice();
  }
}

async function startVoice() {
  isRecording = true;
  setOrbState("listening");
  logActivity("Voice initialized");
  UI.setVoiceRecording(true);
  UI.showToast("Recording... speak now", "info", 2000);

  // Try Tauri first (native arecord)
  const tauriResult = await invokeTauri("start_recording");
  if (tauriResult === "recording_started") {
    UI.showToast("Recording via system audio", "info", 2000);
    return;
  }

  // Fallback: browser MediaRecorder API
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream);
    audioChunks = [];

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      for (const t of stream.getTracks()) t.stop();
      if (audioChunks.length === 0) return;

      UI.showToast("Processing audio...", "info", 2000);
      const blob = new Blob(audioChunks, { type: "audio/webm" });
      const reader = new FileReader();
      reader.onloadend = async () => {
        const base64 = reader.result.split(",")[1];
        try {
          const resp = await fetch(`${API}/voice/transcribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audio: base64, sampleRate: 48000 }),
          });
          const data = await resp.json();
          if (data.text) {
            UI.showToast(`You said: "${data.text}"`, "success", 3000);
            await sendChatMessageDirect(data.text, true);
          } else {
            UI.showToast("No speech detected", "warning", 3000);
          }
        } catch {
          UI.showToast("Transcription unavailable", "warning", 3000);
        }
      };
      reader.readAsDataURL(blob);
    };

    mediaRecorder.start();
  } catch {
    UI.showToast("Microphone access denied", "error", 3000);
    isRecording = false;
    UI.setVoiceRecording(false);
  }
}

async function stopVoice() {
  isRecording = false;
  UI.setVoiceRecording(false);

  try {
    const tauriResult = await Promise.race([
      invokeTauri("stop_recording"),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 8000),
      ),
    ]);
    if (tauriResult) {
      UI.showToast(`You said: "${tauriResult}"`, "success", 3000);
      await sendChatMessageDirect(tauriResult, true);
      return;
    }
  } catch {}

  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
}

// ─── Wake Word Listener ───

let wakeRecognition = null;
let wakeListening = false;
let wakeCommandRecording = false;
let wakeCommandRecorder = null;
let wakeCommandChunks = [];

function isWakeWordEnabled() {
  return localStorage.getItem("flux-wake-word") === "true";
}

function setWakeWordEnabled(val) {
  localStorage.setItem("flux-wake-word", String(val));
  if (val) startWakeWord();
  else stopWakeWord();
  updateWakeWordUI();
}

function updateWakeWordUI() {
  const btn = document.getElementById("wake-word-toggle");
  if (btn) {
    const on = isWakeWordEnabled();
    btn.classList.toggle("active", on);
    btn.title = on ? 'Wake word: Listening for "Flux"' : "Wake word: OFF";
    btn.textContent = on ? "\u{1F399}\uFE0F" : "\u{1F515}";
  }
}

function startWakeWord() {
  if (wakeListening) return;

  const SpeechRecognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    UI.showToast(
      "Speech recognition not supported in this browser",
      "warning",
      3000,
    );
    setWakeWordEnabled(false);
    return;
  }

  wakeRecognition = new SpeechRecognition();
  wakeRecognition.continuous = true;
  wakeRecognition.interimResults = true;
  wakeRecognition.lang = "en-US";

  wakeRecognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcript = event.results[i][0].transcript.toLowerCase().trim();

      // Check for wake word "flux"
      if (transcript.includes("flux") && !wakeCommandRecording) {
        console.log("[Flux] Wake word detected!");
        UI.showToast(
          "Wake word detected! Listening for command...",
          "success",
          2000,
        );
        startWakeCommandRecording();
        return;
      }
    }
  };

  wakeRecognition.onerror = (event) => {
    if (event.error !== "no-speech" && event.error !== "aborted") {
      console.warn("[Flux] Wake word error:", event.error);
    }
  };

  wakeRecognition.onend = () => {
    // Restart if still enabled
    if (isWakeWordEnabled() && wakeListening) {
      try {
        wakeRecognition.start();
      } catch {}
    }
  };

  try {
    wakeRecognition.start();
    wakeListening = true;
    UI.showToast('Wake word active — say "Flux"', "info", 3000);
  } catch (e) {
    console.warn("[Flux] Could not start wake word:", e);
  }
}

function stopWakeWord() {
  wakeListening = false;
  if (wakeRecognition) {
    try {
      wakeRecognition.stop();
    } catch {}
    wakeRecognition = null;
  }
}

function startWakeCommandRecording() {
  wakeCommandRecording = true;

  // Pause wake word recognition while recording command
  if (wakeRecognition) {
    try {
      wakeRecognition.stop();
    } catch {}
  }

  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      wakeCommandRecorder = new MediaRecorder(stream);
      wakeCommandChunks = [];

      wakeCommandRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) wakeCommandChunks.push(e.data);
      };

      wakeCommandRecorder.onstop = async () => {
        for (const t of stream.getTracks()) t.stop();
        wakeCommandRecording = false;

        if (wakeCommandChunks.length === 0) {
          restartWakeWord();
          return;
        }

        UI.showToast("Processing command...", "info", 2000);
        const blob = new Blob(wakeCommandChunks, { type: "audio/webm" });
        const reader = new FileReader();
        reader.onloadend = async () => {
          const base64 = reader.result.split(",")[1];
          try {
            const resp = await fetch(`${API}/voice/transcribe`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ audio: base64, sampleRate: 48000 }),
            });
            const data = await resp.json();
            if (data.text) {
              UI.showToast(`Command: "${data.text}"`, "success", 3000);
              await sendChatMessageDirect(data.text, true);
            } else {
              UI.showToast("No command detected", "warning", 3000);
            }
          } catch {
            UI.showToast("Transcription unavailable", "warning", 3000);
          }
          restartWakeWord();
        };
        reader.readAsDataURL(blob);
      };

      wakeCommandRecorder.start();

      // Auto-stop after 8 seconds of command recording
      setTimeout(() => {
        if (wakeCommandRecorder && wakeCommandRecorder.state !== "inactive") {
          wakeCommandRecorder.stop();
        }
      }, 8000);
    })
    .catch(() => {
      wakeCommandRecording = false;
      restartWakeWord();
    });
}

function restartWakeWord() {
  if (isWakeWordEnabled()) {
    setTimeout(() => {
      if (isWakeWordEnabled() && !wakeListening) {
        startWakeWord();
      }
    }, 500);
  }
}

// ─── TTS ───

// ─── Multi-turn Voice ───

let followUpTimer = null;

// ─── Speech Control ───

let currentAudio = null;
let currentUtterance = null;
let speechQueueStopped = false;

function stopSpeaking() {
  speechQueueStopped = true;
  // Stop API/element audio
  if (currentAudio) {
    try {
      currentAudio.pause();
      currentAudio.currentTime = 0;
    } catch {}
    currentAudio = null;
  }
  // Stop Web Speech
  if ("speechSynthesis" in window) {
    speechSynthesis.cancel();
  }
  currentUtterance = null;
  updateSpeakButton(false);
  // Reset orb from speaking state
  if (currentOrbState === "speaking") {
    setOrbState("idle");
  }
}

function isSpeaking() {
  if (currentAudio && !currentAudio.paused) return true;
  if ("speechSynthesis" in window && speechSynthesis.speaking) return true;
  return false;
}

function updateSpeakButton(speaking) {
  const btn = document.getElementById("speak-stop-btn");
  if (btn) {
    btn.style.display = speaking ? "flex" : "none";
  }
}

// Sequential TTS - doesn't stop existing audio, waits for it to finish
// Uses preloaded audio cache to eliminate gaps between sentences
const preloadedAudio = new Map(); // text -> blob url

// Preload TTS audio for a sentence in background (no blocking)
function preloadSentenceAudio(text) {
  const clean = text
    .replace(/```[\s\S]*?```/g, "code block")
    .replace(/`[^`]+`/g, "code")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/_{1,3}([^_]+)_{1,3}/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^>\s+/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^[\s]*[-*+]\s+/gm, "")
    .replace(/^[\s]*\d+\.\s+/gm, "")
    .replace(/[#*_~>`|\\{}[\]()]/g, "")
    .replace(/[\u{1F600}-\u{1F64F}]/gu, "")
    .replace(/[\u{1F300}-\u{1F5FF}]/gu, "")
    .replace(/[\u{1F680}-\u{1F6FF}]/gu, "")
    .replace(/[\u{1F1E0}-\u{1F1FF}]/gu, "")
    .replace(/[\u{2600}-\u{26FF}]/gu, "")
    .replace(/[\u{2700}-\u{27BF}]/gu, "")
    .replace(/[\u{FE00}-\u{FE0F}]/gu, "")
    .replace(/[\u{200D}]/gu, "")
    .replace(/[\u{1F900}-\u{1F9FF}]/gu, "")
    .replace(/[\u{1FA00}-\u{1FA6F}]/gu, "")
    .replace(/[\u{1FA70}-\u{1FAFF}]/gu, "")
    .replace(/[\u{2300}-\u{23FF}]/gu, "")
    .replace(/[\u{2B50}-\u{2B55}]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!clean) return;
  if (preloadedAudio.has(clean)) return;

  const settings = getVoiceSettings();
  fetch(`${API}/voice/speak`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: clean,
      voice: settings.voice,
      speed: settings.speed,
      pitch: settings.pitch,
    }),
  })
    .then((resp) => (resp.ok ? resp.blob() : null))
    .then((blob) => {
      if (blob && blob.size > 100) {
        // Blob URLs are never collected on their own — evict oldest entries
        // so long sessions don't grow an unbounded list of live blobs.
        if (preloadedAudio.size >= 40) {
          const oldest = preloadedAudio.keys().next().value;
          if (oldest !== undefined) {
            URL.revokeObjectURL(preloadedAudio.get(oldest));
            preloadedAudio.delete(oldest);
          }
        }
        preloadedAudio.set(clean, URL.createObjectURL(blob));
      }
    })
    .catch(() => {});
}

async function speakTextSequential(text) {
  if (!text) return;
  setOrbState("speaking");

  const clean = text
    .replace(/```[\s\S]*?```/g, "code block")
    .replace(/`[^`]+`/g, "code")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/_{1,3}([^_]+)_{1,3}/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^>\s+/gm, "")
    .replace(/^[-*_]{3,}\s*$/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^[\s]*[-*+]\s+/gm, "")
    .replace(/^[\s]*\d+\.\s+/gm, "")
    .replace(/[#*_~>`|\\{}[\]()]/g, "")
    .replace(/[\u{1F600}-\u{1F64F}]/gu, "")
    .replace(/[\u{1F300}-\u{1F5FF}]/gu, "")
    .replace(/[\u{1F680}-\u{1F6FF}]/gu, "")
    .replace(/[\u{1F1E0}-\u{1F1FF}]/gu, "")
    .replace(/[\u{2600}-\u{26FF}]/gu, "")
    .replace(/[\u{2700}-\u{27BF}]/gu, "")
    .replace(/[\u{FE00}-\u{FE0F}]/gu, "")
    .replace(/[\u{200D}]/gu, "")
    .replace(/[\u{1F900}-\u{1F9FF}]/gu, "")
    .replace(/[\u{1FA00}-\u{1FA6F}]/gu, "")
    .replace(/[\u{1FA70}-\u{1FAFF}]/gu, "")
    .replace(/[\u{2300}-\u{23FF}]/gu, "")
    .replace(/[\u{2B50}-\u{2B55}]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!clean) return;

  const settings = getVoiceSettings();

  // Wait for any existing audio to finish
  if (currentAudio && !currentAudio.paused) {
    await new Promise((resolve) => {
      currentAudio.addEventListener("ended", () => resolve(), { once: true });
      setTimeout(resolve, 15000);
    });
  }

  // Check preloaded cache first
  const cachedUrl = preloadedAudio.get(clean);
  if (cachedUrl) {
    preloadedAudio.delete(clean);
    const audio = new Audio(cachedUrl);
    audio.volume = settings.volume;
    currentAudio = audio;
    updateSpeakButton(true);
    await new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(safetyTimer);
        URL.revokeObjectURL(cachedUrl);
        resolve();
      };
      audio.addEventListener("ended", done, { once: true });
      audio.addEventListener("error", done, { once: true });
      const safetyTimer = setTimeout(done, 30000);
      audio.play().catch(done);
    });
    return;
  }

  // Try API TTS
  try {
    const resp = await fetch(`${API}/voice/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: clean,
        voice: settings.voice,
        speed: settings.speed,
        pitch: settings.pitch,
      }),
    });
    if (resp.ok) {
      const blob = await resp.blob();
      if (blob.size > 100) {
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.volume = settings.volume;
        currentAudio = audio;
        updateSpeakButton(true);

        await new Promise((resolve) => {
          let resolved = false;
          const done = () => {
            if (resolved) return;
            resolved = true;
            clearTimeout(safetyTimer);
            URL.revokeObjectURL(url);
            resolve();
          };
          audio.addEventListener("ended", done, { once: true });
          audio.addEventListener("error", done, { once: true });
          const safetyTimer = setTimeout(done, 30000);
          audio.play().catch(done);
        });
        return;
      }
    }
  } catch {}

  // Fallback to Web Speech API
  if ("speechSynthesis" in window) {
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(clean);
      utterance.lang = "en-US";
      utterance.rate = settings.speed || 1.0;
      utterance.pitch = settings.pitch || 1.0;
      utterance.volume = settings.volume || 1.0;
      utterance.onend = () => resolve();
      utterance.onerror = () => resolve();
      speechSynthesis.speak(utterance);
    });
  }
}

async function speakText(text) {
  if (!text) return;
  if (window.__FLUX_TTS_OFF__) return;

  // Stop any existing speech first
  stopSpeaking();

  const clean = text
    // Remove code blocks
    .replace(/```[\s\S]*?```/g, "code block")
    .replace(/`[^`]+`/g, "code")
    // Remove markdown headers
    .replace(/^#{1,6}\s+/gm, "")
    // Remove bold/italic markers
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/_{1,3}([^_]+)_{1,3}/g, "$1")
    // Remove strikethrough
    .replace(/~~([^~]+)~~/g, "$1")
    // Remove blockquotes
    .replace(/^>\s+/gm, "")
    // Remove horizontal rules
    .replace(/^[-*_]{3,}\s*$/gm, "")
    // Remove link syntax, keep text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Remove image syntax
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    // Remove list markers
    .replace(/^[\s]*[-*+]\s+/gm, "")
    .replace(/^[\s]*\d+\.\s+/gm, "")
    // Remove remaining symbols
    .replace(/[#*_~>`|\\{}[\]()]/g, "")
    // Remove emojis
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
    .replace(/[\u{2B50}-\u{2B55}]/gu, "")
    // Collapse whitespace
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!clean) return;

  const settings = getVoiceSettings();

  // Try API TTS
  try {
    const resp = await fetch(`${API}/voice/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: clean,
        voice: settings.voice,
        speed: settings.speed,
        pitch: settings.pitch,
      }),
    });
    if (resp.ok) {
      const blob = await resp.blob();
      if (blob.size > 100) {
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.volume = settings.volume;
        currentAudio = audio;
        updateSpeakButton(true);

        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.catch(() => {
            const retryPlay = () => {
              audio.play().catch(() => {});
              document.removeEventListener("click", retryPlay);
              document.removeEventListener("keydown", retryPlay);
            };
            document.addEventListener("click", retryPlay, { once: true });
            document.addEventListener("keydown", retryPlay, { once: true });
          });
        }
        audio.onended = () => {
          URL.revokeObjectURL(url);
          currentAudio = null;
          updateSpeakButton(false);
        };
        return;
      }
    }
  } catch {}

  // Fallback: Tauri
  const tauriResult = await invokeTauri("speak", { text: clean });
  if (tauriResult === "spoken") return;

  // Last resort: Web Speech
  if ("speechSynthesis" in window) {
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.rate = settings.speed;
    utterance.pitch = settings.pitch;
    utterance.volume = settings.volume;
    utterance.lang = "en-US";
    const voices = speechSynthesis.getVoices();
    const english = voices.filter((v) => v.lang.startsWith("en"));
    if (english.length > 0) utterance.voice = english[0];
    currentUtterance = utterance;
    updateSpeakButton(true);
    utterance.onend = () => {
      currentUtterance = null;
      updateSpeakButton(false);
    };
    speechSynthesis.speak(utterance);
  }
}

function getVoiceSettings() {
  const defaults = { voice: "en_US-ryan-high", speed: 1.0, pitch: 0.9, volume: 1.0 };
  try {
    const saved = JSON.parse(
      localStorage.getItem("flux-voice-settings") || "{}",
    );
    return { ...defaults, ...saved };
  } catch {
    return defaults;
  }
}

// ─── Chat Message Sending ───

async function sendChatMessage() {
  const input = document.getElementById("chat-input");
  if (!input) return;
  const message = input.value.trim();
  if (!message) return;

  input.value = "";
  incrementCommandCount();
  const shouldSpeak = getAutoSpeak();
  await sendChatMessageDirect(message, shouldSpeak);
}

async function sendChatMessageDirect(message, speak = false) {
  // Add user message to conversation thread
  addChatMessage("user", message);
  setOrbState("processing");
  logActivity("Command received");

  let fullReply = "";
  let thinkingShown = true;
  addThinkingMessage();
  // The assistant bubble is created lazily on the first token (or the final
  // done event), so the "Processing…" indicator and an empty streaming
  // bubble never show side by side — that was the double generating box.
  let bubble = null;
  const ensureBubble = () => {
    if (!bubble) {
      if (thinkingShown) {
        removeThinkingMessage();
        thinkingShown = false;
      }
      bubble = addChatMessageStreaming("assistant");
    }
    return bubble;
  };
  let sawError = false;

  try {
    // Use streaming chat so tokens appear as they're generated and the
    // first sentence can be spoken long before the full reply is done.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    const resp = await fetch(`${API}/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!resp.ok) {
      removeThinkingMessage();
      const errData = await resp.json().catch(() => ({}));
      const errMsg = errData.error || `Server error (${resp.status})`;
      UI.showToast(`Error: ${errMsg}`, "error", 5000);
      addChatMessage("system", `Error: ${errMsg}`);
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Assistant bubble is created lazily via ensureBubble() on first token.

    // Progressive TTS: accumulate text and speak each completed sentence
    // Use a queue to ensure sentences are spoken in order without overlap
    let pendingSpeech = "";
    let speechQueue = [];
    let speaking = false;
    speechQueueStopped = false;

    const processQueue = async () => {
      if (speaking || speechQueue.length === 0) return;
      speaking = true;
      while (speechQueue.length > 0 && !speechQueueStopped) {
        const text = speechQueue.shift();
        try {
          await speakTextSequential(text);
        } catch (e) {
          console.warn("[Flux] streaming speakText failed:", e);
        }
      }
      speaking = false;
      updateSpeakButton(false);
      // Reset orb from speaking state
      if (currentOrbState === "speaking") {
        setOrbState("idle");
      }
      // If new sentences arrived while we were finishing, restart
      if (speechQueue.length > 0 && !speechQueueStopped) {
        void processQueue();
      }
    };

    const queueSentence = (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      speechQueue.push(trimmed);
      // Preload audio for this sentence in background (eliminates gap)
      preloadSentenceAudio(trimmed);
      void processQueue();
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload) continue;

        let evt;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }

        if (evt.token) {
          fullReply += evt.token;
          updateChatMessageStreaming(ensureBubble(), fullReply);

          // Accumulate for speech — flush on sentence boundaries
          if (speak) {
            pendingSpeech += evt.token;
            // Split on ALL sentence boundaries within accumulated text, not just at the end.
            // Tokens can span boundaries (e.g. "PM. Could" is one token).
            let boundaryIdx = -1;
            // Find the LAST sentence boundary in the accumulated text
            const match = pendingSpeech.match(/[.!?…][\s]+(?=[A-Z\u0900-\u097F])/g);
            if (match) {
              // Find the position after the last boundary
              let lastMatch;
              const re = /[.!?…][\s]+(?=[A-Z\u0900-\u097F])/g;
              while ((lastMatch = re.exec(pendingSpeech)) !== null) {
                boundaryIdx = lastMatch.index + lastMatch[0].length;
              }
            }
            if (boundaryIdx > 0) {
              const sentences = pendingSpeech.slice(0, boundaryIdx);
              pendingSpeech = pendingSpeech.slice(boundaryIdx);
              // Queue each complete sentence
              for (const s of sentences.split(/(?<=[.!?…])\s+/)) {
                const trimmed = s.trim();
                if (trimmed.length > 1) queueSentence(trimmed);
              }
            }
          }
        } else if (evt.status) {
          updateThinkingMessage(evt.status);
          logActivity(evt.status);
        } else if (evt.done) {
          fullReply = evt.text || fullReply;
          if (fullReply) updateChatMessageStreaming(ensureBubble(), fullReply);
        } else if (evt.error) {
          sawError = true;
          if (thinkingShown) {
            removeThinkingMessage();
            thinkingShown = false;
          }
          if (bubble && !fullReply) {
            bubble.remove();
            bubble = null;
          }
          addChatMessage("system", `Error: ${evt.error}`);
        }
      }
    }

    if (bubble) {
      finalizeChatMessageStreaming(bubble, fullReply);
    } else if (fullReply) {
      finalizeChatMessageStreaming(ensureBubble(), fullReply);
    } else if (!sawError) {
      // Nothing streamed and no error arrived — don't leave the thinking
      // indicator hanging forever.
      removeThinkingMessage();
      addChatMessage("system", "No response received — please try again.");
    }
    setOrbState("idle");

    // Speak any remaining partial sentence after streaming finishes
    if (speak && pendingSpeech.trim()) {
      queueSentence(pendingSpeech);
      pendingSpeech = "";
    }

    // Wait for all queued speech to finish
    if (speak) {
      await new Promise((resolve) => {
        const check = () => {
          if (!speaking && speechQueue.length === 0) resolve();
          else setTimeout(check, 100);
        };
        check();
      });
    }
  } catch (e) {
    removeThinkingMessage();
    thinkingShown = false;
    const msg = e?.name === "AbortError" ? "Request timed out (120s)" : "API not reachable";
    UI.showToast(`Error: ${msg}`, "error", 5000);
    // Keep any partial answer that already streamed in rather than
    // stacking an error box next to it.
    if (bubble && fullReply) {
      finalizeChatMessageStreaming(bubble, fullReply);
    } else {
      addChatMessage("system", `Error: ${msg}`);
    }
    setOrbState("idle");

    // Try Tauri fallback
    try {
      const tauriResult = await Promise.race([
        invokeTauri("send_message", { message }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), 10000),
        ),
      ]);
      if (tauriResult) {
        fullReply = tauriResult;
        if (bubble) {
          updateChatMessageStreaming(bubble, fullReply);
          finalizeChatMessageStreaming(bubble, fullReply);
        } else {
          addChatMessage("assistant", fullReply);
        }
        if (speak) {
          try {
            await speakText(fullReply);
            if (getWakeWordEnabled()) {
              setTimeout(() => {
                if (isWakeWordRunning()) return;
                startFollowUpListen();
              }, 500);
            }
          } catch (e) {
            console.warn("[Flux] speakText failed:", e);
          }
        }
      }
    } catch {}
  }

  if (fullReply) {
    // Multi-turn: after speaking, listen for follow-up
    if (speak && getWakeWordEnabled()) {
      setTimeout(() => {
        if (isWakeWordRunning()) return;
        startFollowUpListen();
      }, 500);
    }
  }
}

// ─── Conversation Thread ───

function addChatMessage(role, content, proactiveMsg) {
  const container = document.getElementById("chat-stream-messages") || document.getElementById("chat-messages");
  if (!container) return;

  const div = document.createElement("div");
  div.className = `chat-msg ${role}`;

  const text = content.length > 2000 ? content.slice(0, 2000) + "..." : content;

  let actionHtml = "";
  if (role === "proactive" && proactiveMsg?.actionLabel) {
    const msgId = proactiveMsg.id ?? "";
    actionHtml = `<div class="chat-proactive-actions">
      <button class="chat-action-btn" onclick="handleProactiveAction('${msgId}', 'act')">${proactiveMsg.actionLabel}</button>
      <button class="chat-action-btn chat-action-dismiss" onclick="handleProactiveAction('${msgId}', 'dismiss')">Dismiss</button>
    </div>`;
  }

  const roleLabel = role === "user" ? "You" : role === "assistant" ? "Flux" : role === "proactive" ? "Suggestion" : "System";
  const rendered = role === "assistant" ? renderMarkdown(text) : escapeHtmlSimple(text);
  div.innerHTML = `<div class="chat-msg-role">${roleLabel}</div><div class="chat-msg-bubble">${rendered}</div>${actionHtml}`;

  container.appendChild(div);
  container.scrollTop = container.scrollHeight;

  // Keep only last 50 messages in DOM
  while (container.children.length > 50) {
    container.removeChild(container.firstChild);
  }
}

// ─── Streaming Chat Bubble Helpers ───

function addChatMessageStreaming(role) {
  const container = document.getElementById("chat-stream-messages") || document.getElementById("chat-messages");
  if (!container) return null;

  const div = document.createElement("div");
  div.className = `chat-msg ${role}`;
  const roleLabel = role === "assistant" ? "Flux" : "You";
  div.innerHTML = `<div class="chat-msg-role">${roleLabel}</div><div class="chat-msg-bubble streaming"></div>`;

  container.appendChild(div);
  container.scrollTop = container.scrollHeight;

  while (container.children.length > 50) {
    container.removeChild(container.firstChild);
  }
  return div;
}

function updateChatMessageStreaming(bubble, text) {
  if (!bubble) return;
  const el = bubble.querySelector(".chat-msg-bubble");
  if (!el) return;
  const truncated = text.length > 2000 ? text.slice(0, 2000) + "..." : text;
  el.innerHTML = renderMarkdown(truncated);
  const container = document.getElementById("chat-stream-messages") || document.getElementById("chat-messages");
  if (container) container.scrollTop = container.scrollHeight;
}

function finalizeChatMessageStreaming(bubble, rawText) {
  if (!bubble) return;
  const el = bubble.querySelector(".chat-msg-bubble");
  if (!el) return;
  el.classList.remove("streaming");
  el.innerHTML = renderMarkdown(rawText || el.textContent || "");
}

// ─── Thinking Indicator ───

let thinkingBubble = null;

function addThinkingMessage() {
  const container = document.getElementById("chat-stream-messages") || document.getElementById("chat-messages");
  if (!container) return;

  const div = document.createElement("div");
  div.className = "chat-msg assistant thinking-msg";
  div.innerHTML = `<div class="chat-msg-role">Flux</div><div class="chat-msg-bubble thinking-bubble"><span class="thinking-text">Processing</span><span class="thinking-dots"><span>.</span><span>.</span><span>.</span></span></div>`;

  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  thinkingBubble = div;
}

function updateThinkingMessage(status) {
  if (!thinkingBubble) return;
  const textEl = thinkingBubble.querySelector(".thinking-text");
  if (textEl) textEl.textContent = status;
}

function removeThinkingMessage() {
  if (thinkingBubble) {
    thinkingBubble.remove();
    thinkingBubble = null;
  }
}

// Handle proactive suggestion actions
async function handleProactiveAction(suggestionId, action) {
  try {
    const resp = await fetch(`${API}/suggestions/${suggestionId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.reply) {
        addChatMessage("assistant", data.reply);
        // Also speak the reply if auto-speak is on
        const settings = getStoredSettings();
        if (settings.autoSpeak) {
          speakText(data.reply);
        }
      }
    }
  } catch {
    // Best-effort
  }
}

function escapeHtmlSimple(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function cleanResponseText(text) {
  if (!text) return "";
  // Strip role prefixes that tiny models sometimes generate
  let clean = text.replace(/^\s*(user|assistant|human|ai|bot)\s*:\s*/gim, "");
  // Remove trailing role prefixes
  clean = clean.replace(/\s*(user|assistant|human|ai|bot)\s*:\s*$/gim, "");
  return clean.trim();
}

function renderMarkdown(text) {
  if (!text) return "";
  const cleaned = cleanResponseText(text);
  let html = escapeHtmlSimple(cleaned);
  // Code blocks (fenced)
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>');
  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
  // Bold
  html = html.replace(/\*{1,3}([^*]+)\*{1,3}/g, '<strong>$1</strong>');
  // Italic
  html = html.replace(/_{1,3}([^_]+)_{1,3}/g, '<em>$1</em>');
  // Strikethrough
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // Headers (must be on own line)
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');
  // Blockquote
  html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
  // Unordered list items
  html = html.replace(/^[\s]*[-*+] (.+)$/gm, '<li>$1</li>');
  html = html.replace(/((?:<li>.*<\/li>\n?)+)/g, '<ul>$1</ul>');
  // Ordered list items
  html = html.replace(/^[\s]*\d+\. (.+)$/gm, '<li>$1</li>');
  // Links
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  // Horizontal rule
  html = html.replace(/^[-*_]{3,}\s*$/gm, '<hr>');
  // Line breaks (double newline = paragraph, single = br)
  html = html.replace(/\n\n+/g, '</p><p>');
  html = html.replace(/\n/g, '<br>');
  html = '<p>' + html + '</p>';
  // Clean up empty paragraphs
  html = html.replace(/<p>\s*<\/p>/g, '');
  // Clean up br inside pre
  html = html.replace(/<pre>([\s\S]*?)<br>([\s\S]*?)<\/pre>/g, '<pre>$1\n$2</pre>');
  return html;
}

function startFollowUpListen() {
  // Listen for 5 seconds after speaking
  clearFollowUpTimer();
  if (typeof startVoice === "function") {
    startVoice();
    followUpTimer = setTimeout(() => {
      if (typeof stopVoice === "function") stopVoice();
    }, 5000);
  }
}

function clearFollowUpTimer() {
  if (followUpTimer) {
    clearTimeout(followUpTimer);
    followUpTimer = null;
  }
}

// ─── Event Listeners ───

function initEventListeners() {
  // Dormant orb: drag to move, click to expand to HUD (medium GUI) with briefing
  const orb = document.getElementById("orb");
  if (orb) {
    orb.addEventListener("click", () => {
      // A real drag (moving the orb around) must not expand the window
      if (lastPressDragged) return;
      setMode("hud");
      showStartupBriefing();
    });
  }

  // Dashboard close → HUD
  const dashClose = document.getElementById("dash-close");
  if (dashClose) {
    dashClose.addEventListener("click", () => setMode("hud"));
  }

  // Dormant orb click → restore to HUD
  const dormantOrb = document.getElementById("orb");
  if (dormantOrb) {
    dormantOrb.addEventListener("click", () => setMode("hud"));
    dormantOrb.style.cursor = "pointer";
  }

  // HUD minimize → dormant (floating orb)
  const hudMinimize = document.getElementById("hud-minimize");
  if (hudMinimize) {
    hudMinimize.addEventListener("click", () => setMode("dormant"));
  }

  // Pause/Stop speech button
  const speakStopBtn = document.getElementById("speak-stop-btn");
  if (speakStopBtn) {
    speakStopBtn.addEventListener("click", () => {
      if (isSpeaking()) {
        stopSpeaking();
      }
    });
  }

  // HUD action buttons
  document.querySelectorAll(".action-btn, .hud-action, .jarvis-action-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.action;
      switch (action) {
        case "dashboard":
          setMode("dashboard");
          break;
        case "memory":
          setMode("dashboard");
          switchTab("memory");
          break;
        case "explain":
          showExplain();
          break;
        case "voice":
          toggleVoice();
          break;
        case "wake-word":
          setWakeWordEnabled(!isWakeWordEnabled());
          break;
        case "auto-speak":
          setAutoSpeak(!getAutoSpeak());
          break;
        case "stop-speaking":
          stopSpeaking();
          break;
        case "settings":
          setMode("dashboard");
          switchTab("settings");
          break;
      }
    });
  });

  // Dashboard tabs
  const tabsContainer = document.getElementById("dash-tabs");
  if (tabsContainer) {
    tabsContainer.addEventListener("click", (e) => {
      const tab = e.target.closest(".tab");
      if (tab) switchTab(tab.dataset.tab);
    });
  }

  // Command palette input
  const paletteInput = document.getElementById("palette-input");
  if (paletteInput) {
    paletteInput.addEventListener("input", (e) => {
      paletteSelectedIndex = 0;
      renderPaletteResults(e.target.value);
    });

    paletteInput.addEventListener("keydown", (e) => {
      const results = document.querySelectorAll(".palette-item");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        paletteSelectedIndex = Math.min(
          paletteSelectedIndex + 1,
          results.length - 1,
        );
        updatePaletteSelection(results);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        paletteSelectedIndex = Math.max(paletteSelectedIndex - 1, 0);
        updatePaletteSelection(results);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const selected = results[paletteSelectedIndex];
        if (selected) {
          selected.click();
        } else if (paletteInput.value.trim()) {
          const msg = paletteInput.value.trim();
          toggleCommandPalette();
          sendChatMessageDirect(msg, getAutoSpeak());
        }
      }
    });
  }

  const backdrop = document.getElementById("palette-backdrop");
  if (backdrop) {
    backdrop.addEventListener("click", toggleCommandPalette);
  }

  // Chat input
  const chatInput = document.getElementById("chat-input");
  const chatSend = document.getElementById("chat-send");
  if (chatInput && chatSend) {
    chatSend.addEventListener("click", () => sendChatMessage());
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    });
  }

  // Chat clear button
  const chatClear = document.getElementById("chat-clear");
  if (chatClear) {
    chatClear.addEventListener("click", () => {
      const container = document.getElementById("chat-stream-messages");
      if (container) container.innerHTML = "";
    });
  }

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    // Ctrl+K → Command Palette
    if (e.ctrlKey && e.key === "k") {
      e.preventDefault();
      toggleCommandPalette();
      return;
    }

    // Ctrl+Shift+V → Push-to-talk voice
    if (e.ctrlKey && e.shiftKey && e.key === "V") {
      e.preventDefault();
      toggleVoice();
      return;
    }

    // Escape → close palette or navigate back
    if (e.key === "Escape") {
      const palette = document.getElementById("command-palette");
      if (palette && !palette.classList.contains("hidden")) {
        toggleCommandPalette();
      } else if (state.mode === "dashboard") {
        setMode("hud");
      } else if (state.mode === "hud") {
        setMode("dormant");
      }
      return;
    }

    // Number keys for quick mode switch
    if (!isInputFocused()) {
      if (e.key === "1") setMode("dormant");
      if (e.key === "2") setMode("hud");
      if (e.key === "3") setMode("dashboard");
    }
  });
}

function isInputFocused() {
  const el = document.activeElement;
  return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
}

// ─── Tab Switching ───

let activeTabRefreshInterval = null;
let activeTabName = null;

function switchTab(tabName) {
  // Clear previous tab refresh interval
  if (activeTabRefreshInterval) {
    clearInterval(activeTabRefreshInterval);
    activeTabRefreshInterval = null;
  }
  activeTabName = tabName;

  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });

  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `panel-${tabName}`);
  });

  if (tabName === "sensors") {
    UI.renderSensorsDetail(state.sensors);
    // Auto-refresh sensors every 5 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "sensors") {
        UI.renderSensorsDetail(state.sensors);
      }
    }, 5000);
  } else if (tabName === "memory") {
    UI.renderMemoryPage();
    // Auto-refresh memory every 5 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "memory") {
        UI.renderMemoryPage();
      }
    }, 5000);
  } else if (tabName === "graph") {
    startGraph();
    // Fetch initial data if graph is empty
    if (state.thoughts.length === 0) {
      fetchInitialGraphData();
    }
  } else {
    // Leaving the graph tab must stop its render loop — otherwise it keeps
    // redrawing a display:none canvas at 60fps forever.
    stopGraph();
  }

  if (tabName === "goals") {
    fetchAndRenderGoals();
    // Auto-refresh goals every 5 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "goals") {
        fetchAndRenderGoals();
      }
    }, 5000);
  } else if (tabName === "projects") {
    fetchAndRenderProjects();
    // Auto-refresh projects every 5 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "projects") {
        fetchAndRenderProjects();
      }
    }, 5000);
  } else if (tabName === "agents") {
    fetchAndRenderAgents();
    // Auto-refresh agents every 5 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "agents") {
        fetchAndRenderAgents();
      }
    }, 5000);
  } else if (tabName === "timeline") {
    fetchAndRenderTimeline();
    // Auto-refresh timeline every 10 seconds
    activeTabRefreshInterval = setInterval(() => {
      if (activeTabName === "timeline") {
        fetchAndRenderTimeline();
      }
    }, 10000);
  } else if (tabName === "settings") {
    UI.renderSettingsDetail();
  }
}

async function fetchAndRenderGoals() {
  try {
    const resp = await fetch(`${API}/goals`);
    const data = await resp.json();
    UI.renderGoalsDetail(data.goals || []);
  } catch {
    UI.renderGoalsDetail([]);
  }
}

async function fetchInitialGraphData() {
  try {
    const resp = await fetch(`${API}/state`);
    if (!resp.ok) return;
    const data = await resp.json();
    const thoughts = data.recentThoughts || [];
    if (Array.isArray(thoughts) && thoughts.length > 0) {
      updateGraphFromThoughts(thoughts);
    }
  } catch {}
}

async function fetchAndRenderProjects() {
  try {
    const resp = await fetch(`${API}/projects`);
    const data = await resp.json();
    UI.renderProjectsDetail(data.projects || []);
  } catch {
    UI.renderProjectsDetail([]);
  }
}

async function fetchAndRenderAgents() {
  try {
    const resp = await fetch(`${API}/agents`);
    const data = await resp.json();
    UI.renderAgentsDetail(data.agents || []);

    // Wire agent actions
    window.__agentActions = {
      async create(spec) {
        await fetch(`${API}/agents`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ spec }),
        });
        fetchAndRenderAgents();
      },
      async createAI(description) {
        await fetch(`${API}/agents`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ description }),
        });
        fetchAndRenderAgents();
      },
      async toggle(id) {
        await fetch(`${API}/agents/${id}/toggle`, { method: "POST" });
        fetchAndRenderAgents();
      },
      async delete(id) {
        if (!confirm("Delete this agent?")) return;
        await fetch(`${API}/agents/${id}`, { method: "DELETE" });
        fetchAndRenderAgents();
      },
    };
  } catch {
    UI.renderAgentsDetail([]);
  }
}

async function fetchAndRenderTimeline() {
  try {
    const resp = await fetch(`${API}/timeline?limit=30`);
    const data = await resp.json();
    UI.renderTimelineDetail(data.events || []);
  } catch {
    UI.renderTimelineDetail([]);
  }
}

// ─── Command Palette ───

const commands = [
  {
    icon: "\u{1F50E}",
    text: "Explain current thought",
    hint: "Explain",
    action: "explain",
  },
  {
    icon: "\u{1F4CB}",
    text: "Summarize today",
    hint: "Summary",
    action: "summary",
  },
  {
    icon: "\u{1F914}",
    text: "What are you doing",
    hint: "Status",
    action: "status",
  },
  { icon: "\u{1F4BE}", text: "Open memory", hint: "Memory", action: "memory" },
  { icon: "\u{1F50D}", text: "Search files", hint: "Search", action: "search" },
  {
    icon: "\u{2699}\uFE0F",
    text: "Run planner",
    hint: "Planner",
    action: "planner",
  },
  { icon: "\u{1F916}", text: "Start agent", hint: "Agent", action: "agent" },
  {
    icon: "\u{1F3AF}",
    text: "Open dashboard",
    hint: "Dashboard",
    action: "dashboard",
  },
  { icon: "\u{1F504}", text: "Switch to HUD", hint: "HUD", action: "hud" },
  {
    icon: "\u{23F8}\uFE0F",
    text: "Switch to dormant",
    hint: "Dormant",
    action: "dormant",
  },
  {
    icon: "\u{1F399}\uFE0F",
    text: "Toggle voice",
    hint: "Voice",
    action: "voice",
  },
  {
    icon: "\u{2699}\uFE0F",
    text: "Open settings",
    hint: "Settings",
    action: "settings",
  },
];

let paletteSelectedIndex = 0;

function toggleCommandPalette() {
  const palette = document.getElementById("command-palette");
  if (!palette) return;

  if (palette.classList.contains("hidden")) {
    palette.classList.remove("hidden");
    const input = document.getElementById("palette-input");
    if (input) {
      input.value = "";
      setTimeout(() => input.focus(), 50);
    }
    paletteSelectedIndex = 0;
    renderPaletteResults("");
  } else {
    palette.classList.add("hidden");
  }
}

function renderPaletteResults(query) {
  const results = document.getElementById("palette-results");
  if (!results) return;

  const q = query.toLowerCase();
  const filtered = commands.filter(
    (c) => c.text.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q),
  );

  results.innerHTML = filtered
    .map(
      (c, i) =>
        `<div class="palette-item ${i === paletteSelectedIndex ? "selected" : ""}" data-index="${i}">
      <span class="palette-item-icon">${c.icon}</span>
      <span class="palette-item-text">${c.text}</span>
      <span class="palette-item-hint">${c.hint}</span>
    </div>`,
    )
    .join("");

  results.querySelectorAll(".palette-item").forEach((item) => {
    item.addEventListener("click", () => {
      const idx = parseInt(item.dataset.index);
      executeCommand(filtered[idx]);
    });
  });
}

function updatePaletteSelection(results) {
  results.forEach((el, i) => {
    el.classList.toggle("selected", i === paletteSelectedIndex);
  });
  const selected = results[paletteSelectedIndex];
  if (selected) selected.scrollIntoView({ block: "nearest" });
}

function executeCommand(cmd) {
  if (!cmd) return;
  toggleCommandPalette();

  switch (cmd.action) {
    case "dashboard":
      setMode("dashboard");
      break;
    case "hud":
      setMode("hud");
      break;
    case "dormant":
      setMode("dormant");
      break;
    case "memory":
      setMode("dashboard");
      switchTab("memory");
      break;
    case "settings":
      setMode("dashboard");
      switchTab("settings");
      break;
    case "explain":
      showExplain();
      break;
    case "voice":
      toggleVoice();
      break;
    default:
      console.log(`[Flux] Command: ${cmd.action}`);
  }
}

// ─── Explain Current Thought ───

function showExplain() {
  const existing = document.getElementById("explain-modal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "explain-modal";
  modal.innerHTML = `
    <div class="palette-backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,0.5);backdrop-filter:blur(4px);z-index:999;"></div>
    <div style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:500px;max-height:70vh;overflow-y:auto;background:rgba(25,30,40,0.95);backdrop-filter:blur(24px);border:1px solid rgba(85,214,255,0.15);border-radius:16px;padding:24px;z-index:1000;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
      <h2 style="font-size:16px;font-weight:600;color:#55D6FF;margin-bottom:16px;">Current Thought</h2>
      <div style="font-size:13px;color:#F5F7FA;line-height:1.6;margin-bottom:12px;">
        <strong style="color:#55D6FF;">Thought:</strong> ${escapeHtml(state.cognition)}<br><br>
        <strong style="color:#7C8BFF;">Evidence:</strong><br>
        - Goal "${escapeHtml(state.goal.name)}" at ${state.goal.progress}%<br>
        - ${state.sensors.filter((s) => s.status === "healthy").length} sensors active<br>
        - ${state.thoughts.length} thoughts in graph<br><br>
        <strong style="color:#49E38A;">Confidence:</strong> ${state.confidence.primary}%<br>
        <strong style="color:#A0AEC0;">Alternative:</strong> ${escapeHtml(state.confidence.alt)} (${state.confidence.altValue}%)
      </div>
      <button id="explain-close-btn" style="width:100%;padding:10px;border-radius:8px;background:rgba(85,214,255,0.1);border:1px solid rgba(85,214,255,0.2);color:#55D6FF;font-size:12px;cursor:pointer;">Close</button>
    </div>
  `;
  document.body.appendChild(modal);

  document
    .getElementById("explain-close-btn")
    .addEventListener("click", () => modal.remove());
  modal
    .querySelector(".palette-backdrop")
    .addEventListener("click", () => modal.remove());
}

// ─── Helpers ───

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Settings helper (defined here, also in components.js) ───

function getStoredSettings() {
  try {
    const raw = localStorage.getItem("flux-settings");
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    voice: "en_US-ryan-high",
    speed: 1.0,
    pitch: 0.9,
    volume: 1.0,
    model: "qwen2.5:3b",
    autoSpeak: false,
  };
}

// ─── Wake word state check ───

function isWakeWordRunning() {
  return wakeListening;
}

// ─── Subscribe to Data Events ───

function bindDataEvents() {
  on("time", UI.updateTime);
  on("cpu", UI.updateCpu);
  on("ram", UI.updateRam);
  on("disk", UI.updateDisk);
  on("weather", UI.updateWeather);
  on("connection", (connected) => UI.updateStatusText(connected, state.isStale));
  on("staleness", (isStale) => UI.updateStatusText(state.connected, isStale));
  on("cognition", (text) => {
    UI.updateCognition(text);
    UI.updateDashboardCognition(
      text,
      state.pipelineStage,
      state.pipelineStageName,
    );
  });
  on("goal", UI.updateGoal);
  on("prediction", UI.updatePrediction);
  on("focus", UI.updateFocus);
  on("tasks", UI.updateTasks);
  on("memories", UI.updateMemories);
  on("sensors", UI.updateSensors);
  on("thought", (thoughts) => {
    UI.updateThought(thoughts);
    // Update thought graph from SSE data
    updateGraphFromThoughts(thoughts);
  });
  on("worldModel", UI.updateWorldModel);
  on("mood", UI.updateMood);
  on("confidence", UI.updateConfidence);
  on("model", UI.updateModel);
  on("timeline", UI.updateTimeline);
  on("dashMemory", UI.updateDashMemory);
  on("suggestions", (suggestions) => {
    if (suggestions && suggestions.length > 0) {
      const latest = suggestions[0];
      UI.showToast(`💡 ${latest.message}`, latest.priority === "high" ? "warning" : "info", 6000);
    }
  });

  // Handle proactive messages from runtime — show in conversation thread
  on("proactiveMessage", (msg) => {
    // Add to conversation as a system message with action button
    addChatMessage("proactive", msg.content, msg);

    // Also show toast for high-priority
    if (msg.priority === "high" || msg.priority === "warning") {
      const icon = msg.type === "alert" ? "⚠️" : "💡";
      UI.showToast(`${icon} ${msg.content}`, msg.priority === "high" ? "warning" : "info", 8000);
    }
  });

  // Handle proactive speech — speak when auto-speak is ON
  on("proactiveSpeak", (data) => {
    const settings = getStoredSettings();
    if (settings.autoSpeak && data.text) {
      speakText(data.text);
    }
  });

  on("chatHistory", (messages) => {
    // Populate conversation thread from history
    const container = document.getElementById("chat-messages");
    if (container && container.children.length === 0 && messages.length > 0) {
      const recent = messages.slice(-20);
      for (const m of recent) {
        addChatMessage(m.role, m.content);
      }
    }
  });
}

// ─── Initialize ───

async function init() {
  // Show boot screen first
  setMode("boot");
  await runBootSequence();

  // Then transition directly to HUD
  bindDataEvents();
  initEventListeners();
  initDrag();
  startDataEngine();
  setMode("hud");
  logActivity("System online");

  // Update toggle states
  updateAutoSpeakUI();
  updateWakeWordUI();

  // Start wake word if enabled
  if (isWakeWordEnabled()) {
    startWakeWord();
  }

  // Fetch startup data (sensors, weather, model)
  fetchStartupData();
  startWeatherPolling();

  // Apply stored LLM Source / model choices to the backend router
  UI.pushModelConfig();

  // Start uptime timer
  startUptimeTimer();

  // Update date immediately and every minute
  UI.updateDate();
  setInterval(UI.updateDate, 60000);

  showStartupBriefing();
}

// ─── Uptime Timer ───
let uptimeSeconds = 0;
let commandCount = 0;

function startUptimeTimer() {
  UI.updateUptime(uptimeSeconds);
  setInterval(() => {
    uptimeSeconds++;
    UI.updateUptime(uptimeSeconds);
    UI.updateSessionInfo(1, commandCount);
  }, 1000);
}

export function incrementCommandCount() {
  commandCount++;
  UI.updateSessionInfo(1, commandCount);
}

// ─── Boot Sequence ───

async function runBootSequence() {
  const progress = document.getElementById("boot-progress");
  const steps = document.querySelectorAll(".boot-step");
  const statusText = document.getElementById("boot-status-text");
  const bootOrb = document.getElementById("boot-orb");
  if (!progress || steps.length === 0) return;

  const stepKeys = ["sensors", "model", "cognitive", "ready"];

  function activateStep(index) {
    steps.forEach((s, i) => {
      s.classList.remove("active", "done");
      if (i < index) s.classList.add("done");
      else if (i === index) s.classList.add("active");
    });
    progress.style.width = `${((index + 1) / stepKeys.length) * 100}%`;
  }

  // Phase 1: Power detection — faint cyan point
  if (bootOrb) bootOrb.style.opacity = "0.3";
  if (statusText) statusText.textContent = "INITIALIZING";
  await sleep(600);

  // Phase 2: Core formation — expand and brighten
  if (bootOrb) {
    bootOrb.style.transition = "opacity 1.2s ease";
    bootOrb.style.opacity = "0.7";
  }
  activateStep(0);
  if (statusText) statusText.textContent = "SYNCHRONIZING";
  await fetch(`${API}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  await sleep(400);

  // Phase 3: System synchronization — full visibility
  if (bootOrb) bootOrb.style.opacity = "1";
  activateStep(1);
  await fetch(`${API}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  await sleep(300);

  // Phase 4: Intelligence online
  activateStep(2);
  if (statusText) statusText.textContent = "CORE ONLINE";
  await sleep(400);

  // Phase 5: Ready
  activateStep(3);
  await sleep(300);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Startup Greeting (Orb) ───

async function showOrbGreeting() {
  const bubble = document.getElementById("orb-greeting");
  if (!bubble) return;

  let greeting = "";
  let speak = "";
  try {
    const resp = await fetch(`${API}/boot/briefing`);
    if (resp.ok) {
      const data = await resp.json();
      greeting = (data.greeting || "").trim();
      speak = (data.spokenText || "").trim();
    }
  } catch {}

  if (!greeting) {
    const h = new Date().getHours();
    const part = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
    greeting = `Good ${part}`;
  }

  bubble.textContent = greeting;
  bubble.hidden = false;

  // Speak the little brief — short greeting, or the full spoken briefing.
  try {
    await speakText(speak || greeting);
  } catch {}

  // Fade out after a few seconds
  setTimeout(() => {
    bubble.classList.add("leaving");
    setTimeout(() => {
      bubble.hidden = true;
      bubble.classList.remove("leaving");
    }, 900);
  }, 4000);
}

// ─── Startup Briefing ───

async function showStartupBriefing() {
  let briefingData;
  try {
    const resp = await fetch(`${API}/boot/briefing`);
    if (!resp.ok) return;
    briefingData = await resp.json();
  } catch {
    return;
  }

  const {
    greeting = "",
    timeString = "",
    markdown = "",
    news = [],
    goals = [],
    systemStatus = {},
    spokenText = "",
  } = briefingData;

  // If no markdown, build a basic one
  const displayHtml = markdown || buildFallbackBriefing(briefingData);

  const modal = document.createElement("div");
  modal.id = "briefing-modal";
  modal.innerHTML = `
    <div class="palette-backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,0.5);backdrop-filter:blur(4px);z-index:999;"></div>
    <div style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:520px;max-height:75vh;overflow-y:auto;background:rgba(25,30,40,0.95);backdrop-filter:blur(24px);border:1px solid rgba(85,214,255,0.15);border-radius:16px;padding:24px;z-index:1000;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
      <div class="briefing-container">${displayHtml}</div>
      <button id="briefing-close-btn" style="width:100%;padding:10px;margin-top:16px;border-radius:8px;background:rgba(85,214,255,0.1);border:1px solid rgba(85,214,255,0.2);color:#55D6FF;font-size:12px;cursor:pointer;">Got it</button>
    </div>
  `;
  document.body.appendChild(modal);

  document
    .getElementById("briefing-close-btn")
    .addEventListener("click", () => modal.remove());
  modal
    .querySelector(".palette-backdrop")
    .addEventListener("click", () => modal.remove());
  setTimeout(() => {
    if (modal.parentNode) modal.remove();
  }, 20000);

  // Speak the briefing
  if (spokenText) {
    try {
      await speakText(spokenText);
    } catch {}
  }
}

function buildFallbackBriefing(data) {
  const lines = [];
  lines.push(`<h2 style="font-size:16px;font-weight:600;color:#55D6FF;margin-bottom:16px;">\u{1F44B} ${escapeHtml(data.greeting || "Hello!")}</h2>`);

  if (data.recap) {
    lines.push(`<div style="margin-bottom:12px;"><strong style="color:#7C8BFF;">Yesterday</strong>`);
    const recapLines = data.recap.split("\n").filter(l => l.trim());
    recapLines.forEach(l => {
      if (l.startsWith("- ")) lines.push(`<div style="font-size:12px;color:#F5F7FA;margin:2px 0;">\u2022 ${escapeHtml(l.slice(2))}</div>`);
    });
    lines.push(`</div>`);
  }

  if (data.news && data.news.length > 0) {
    lines.push(`<div style="margin-bottom:12px;"><strong style="color:#7C8BFF;">\u{1F4F0} Headlines</strong>`);
    data.news.forEach(n => {
      const link = n.url ? `<a href="${n.url}" target="_blank" style="color:#55D6FF;text-decoration:none;">${escapeHtml(n.title)}</a>` : escapeHtml(n.title);
      lines.push(`<div style="font-size:12px;color:#F5F7FA;margin:2px 0;">\u2022 ${link}</div>`);
    });
    lines.push(`</div>`);
  }

  if (data.goals && data.goals.length > 0) {
    lines.push(`<div style="margin-bottom:12px;"><strong style="color:#7C8BFF;">\u{1F3AF} Goals</strong>`);
    data.goals.forEach(g => {
      lines.push(`<div style="font-size:12px;color:#F5F7FA;margin:2px 0;">\u2022 ${escapeHtml(g.name)} — ${g.progress}%</div>`);
    });
    lines.push(`</div>`);
  }

  if (data.systemStatus) {
    const s = data.systemStatus;
    lines.push(`<div style="font-size:10px;color:#A0AEC0;margin-top:8px;">\u{1F4BB} ${s.cpu || "?"} CPU \u00B7 ${s.memory || "?"} RAM \u00B7 \u{1F50B} ${s.battery || "?"} \u00B7 \u{1F4C8} ${s.git || "?"} \u00B7 \u23F1 ${s.uptime || "?"}</div>`);
  }

  return lines.join("\n");
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return "morning";
  if (h < 17) return "afternoon";
  return "evening";
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
