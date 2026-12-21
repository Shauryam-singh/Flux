import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ServiceContext } from "@ai-agent/services-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRemindersService } from "../impl/reminders-service.js";

// The service shells out to notify-send when a timed reminder fires
vi.mock("node:child_process", () => ({
  execSync: vi.fn(),
}));

// We need to mock the fs module to avoid writing to the real filesystem
vi.mock("node:fs", () => {
  const store = new Map<string, string>();
  return {
    readFileSync: vi.fn((p: string) => {
      return store.get(p) ?? "";
    }),
    writeFileSync: vi.fn((p: string, data: string | Buffer) => {
      store.set(p, typeof data === "string" ? data : data.toString());
    }),
    existsSync: vi.fn((p: string) => {
      return store.has(p);
    }),
    mkdirSync: vi.fn(),
  };
});

function createMockContext(): ServiceContext {
  return {
    sessionId: "test-session",
    memory: {
      add: vi.fn().mockResolvedValue(undefined),
      history: vi.fn().mockResolvedValue([]),
    } as unknown as ServiceContext["memory"],
    provider: null,
    reply: vi.fn(),
    speak: vi.fn(),
    emit: vi.fn(),
  };
}

describe("reminders service", () => {
  let service: ReturnType<typeof createRemindersService>;
  let ctx: ServiceContext;

  beforeEach(() => {
    service = createRemindersService();
    ctx = createMockContext();
    // Clear the mocked fs store between tests
    vi.mocked(fs.writeFileSync).mockClear();
    vi.mocked(fs.readFileSync).mockReturnValue("");
  });

  it("should add a reminder", async () => {
    const result = await service.execute("add buy groceries", ctx);
    expect(result.text).toMatch(/buy groceries/);
    expect(ctx.reply).toHaveBeenCalled();
    expect(ctx.memory.add).toHaveBeenCalledWith("user", "add buy groceries");
  });

  it("should not set a fire time for untimed reminders", async () => {
    const result = await service.execute("add buy groceries", ctx);
    expect(result.text).not.toContain("fires at");
  });

  it("fires timed reminders at their due time", async () => {
    vi.useFakeTimers();
    try {
      // Working in-memory disk — the shared mock returns "" on read, which
      // would break the fire-time reload
      let disk = "";
      vi.mocked(fs.readFileSync).mockImplementation(() => disk);
      vi.mocked(fs.writeFileSync).mockImplementation((_p, data) => {
        disk = String(data);
      });

      const result = await service.execute(
        "remind me to stretch in 1 minute",
        ctx,
      );
      expect(result.text).toContain("stretch");
      expect(result.text).toContain("fires at");

      vi.advanceTimersByTime(60_000);
      const { execSync } = await import("node:child_process");
      expect(execSync).toHaveBeenCalledWith(
        expect.stringContaining("stretch"),
        expect.anything(),
      );

      // Fired reminders complete themselves and leave the active list
      const list = await service.execute("list my reminders", ctx);
      expect(list.text).not.toContain("stretch");
    } finally {
      vi.useRealTimers();
    }
  });

  it("should list reminders", async () => {
    // First add a reminder so there's something to list
    await service.execute("add buy milk", ctx);
    // Reset mocks to check list output
    vi.mocked(ctx.reply).mockClear();

    // Set up the mock to return the previously written data
    const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
    if (writeCall) {
      vi.mocked(fs.readFileSync).mockReturnValue(writeCall[1] as string);
    }

    const result = await service.execute("list my reminders", ctx);
    expect(result.text).toContain("buy milk");
  });

  it("should complete a reminder", async () => {
    // Add a reminder
    await service.execute("add clean the house", ctx);

    // Grab the written data to feed back to readFileSync
    const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0];
    if (writeCall) {
      vi.mocked(fs.readFileSync).mockReturnValue(writeCall[1] as string);
    }

    const result = await service.execute("complete clean the house", ctx);
    expect(result.text).toMatch(/Completed: "clean the house"/);
  });
});
