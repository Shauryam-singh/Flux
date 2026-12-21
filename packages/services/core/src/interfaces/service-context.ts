import type { Memory } from "@ai-agent/agent";
import type { InferenceTask } from "@ai-agent/shared";

export interface LlmProvider {
  complete(req: {
    model: string;
    prompt: string;
    messages?: readonly { role: string; content: string }[];
    temperature?: number;
    maxTokens?: number;
    task?: InferenceTask;
  }): Promise<{ text: string }>;

  completeStream?(
    req: {
      model: string;
      prompt: string;
      messages?: readonly { role: string; content: string }[];
      temperature?: number;
      maxTokens?: number;
      task?: InferenceTask;
    },
    callbacks: {
      onToken?: (token: string) => void;
      onDone?: (response: { text: string }) => void;
      onError?: (error: Error) => void;
    },
  ): Promise<void>;
}

export interface SystemContext {
  battery: { level: number; charging: boolean; timeRemaining?: number } | null;
  sensors: Record<string, unknown>;
  goals: Array<{ name: string; progress: number; status: string }>;
  /** Stored project memories, so a reply can recall what the user works on. */
  projects?: Array<{ name: string; description?: string }>;
  recentActivity: string[];
  memoryStats: { totalMemories: number } | null;
  currentTime: string;
  platform: string;
}

export interface CognitiveContext {
  activeGoal: { title: string; progress: number } | null;
  recentThoughts: Array<{ type: string; content: string; confidence: number }>;
  recentObservations: Array<{ title: string; detail: string; score: number }>;
}

export interface ServiceContext {
  sessionId: string;
  memory: Memory;
  provider: LlmProvider | null;
  reply(text: string): void;
  speak(text: string): void;
  emit(event: string, data: unknown): void;
  getSystemContext?: (() => Promise<SystemContext>) | undefined;
  cognitiveContext?: CognitiveContext | undefined;
}
