import { describe, expect, it } from "vitest";

import { classifyInferenceTask } from "../model/inference-task.js";

describe("classifyInferenceTask", () => {
  it("treats greetings as small talk", () => {
    expect(classifyInferenceTask("hi")).toBe("smalltalk");
    expect(classifyInferenceTask("thanks!")).toBe("smalltalk");
  });

  it("detects coding work", () => {
    expect(classifyInferenceTask("write a hello world in python")).toBe(
      "coding",
    );
    expect(classifyInferenceTask("fix the bug in the router")).toBe("coding");
  });

  it("detects complex, multi-step requests", () => {
    expect(
      classifyInferenceTask(
        "Analyze this design, then outline a migration plan, and finally list the risks.",
      ),
    ).toBe("complex");
  });

  it("defaults ordinary questions to conversation", () => {
    expect(classifyInferenceTask("what is the capital of france")).toBe(
      "conversation",
    );
    expect(classifyInferenceTask("how are you")).toBe("conversation");
  });
});
