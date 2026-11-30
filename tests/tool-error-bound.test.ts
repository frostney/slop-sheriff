import { describe, expect, test } from "bun:test";
import { generateText, isStepCount, jsonSchema, tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { boundToolErrors, boundToolErrorText, toolErrorBoundMiddleware, toolErrorCharacterLimit } from "../src/models/tool-error-bound";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

// The #52 shape: a tool call whose input is an unterminated JSON string.
function runawayModel(prompts: unknown[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doGenerate: async (options): Promise<LanguageModelV4GenerateResult> => {
      prompts.push(structuredClone(options.prompt));
      call += 1;
      return call === 1
        ? { content: [{ type: "tool-call", toolCallId: "c1", toolName: "probe", input: `{"value":"${"x".repeat(60_000)}END` }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage, warnings: [] }
        : { content: [{ type: "text", text: "DONE" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
    },
  });
}

const tools = {
  probe: tool({ inputSchema: jsonSchema({ type: "object", properties: { value: { type: "string" } }, required: ["value"] }), execute: async () => "ok" }),
};

function toolResultOutput(prompt: unknown): { type: string; value: string } {
  const messages = prompt as { role: string; content: { type: string; output?: { type: string; value: string } }[] }[];
  const part = messages.flatMap(message => message.role === "tool" ? message.content : []).find(entry => entry.type === "tool-result");
  if (!part?.output) throw new Error("Expected a tool result in the next prompt");
  return part.output;
}

describe("tool error bound", () => {
  test("the SDK echoes an unparseable tool call's whole input into the next prompt", async () => {
    const prompts: unknown[] = [];
    await generateText({ model: runawayModel(prompts), tools, prompt: "Call probe.", stopWhen: isStepCount(2) });
    const output = toolResultOutput(prompts[1]);
    expect(output.type).toBe("error-text");
    expect(output.value.length).toBeGreaterThan(60_000);
  });

  test("bounds that echo in the prompt sent to the model, keeping the error's start and end", async () => {
    const prompts: unknown[] = [];
    const model = wrapLanguageModel({ model: runawayModel(prompts), middleware: toolErrorBoundMiddleware });
    const result = await generateText({ model, tools, prompt: "Call probe.", stopWhen: isStepCount(2) });
    expect(result.text).toBe("DONE");
    const output = toolResultOutput(prompts[1]);
    expect(output.type).toBe("error-text");
    expect(output.value.length).toBeLessThan(toolErrorCharacterLimit + 100);
    expect(output.value).toContain("Invalid input for tool probe");
    expect(output.value).toContain("characters of this tool error omitted");
    expect(output.value).toContain("END");
    // The stored conversation keeps the full error; only the request is bounded.
    const stored = result.steps[0]?.response.messages.flatMap(message => message.role === "tool" ? message.content : []);
    expect(JSON.stringify(stored).length).toBeGreaterThan(60_000);
  });

  test("leaves normal results, small errors and their prompt objects unchanged", () => {
    const prompt = [
      { role: "user" as const, content: [{ type: "text" as const, text: "x".repeat(10_000) }] },
      { role: "tool" as const, content: [
        { type: "tool-result" as const, toolCallId: "a", toolName: "read", output: { type: "text" as const, value: "y".repeat(50_000) } },
        { type: "tool-result" as const, toolCallId: "b", toolName: "read", output: { type: "error-text" as const, value: "short failure" } },
      ] },
    ];
    expect(boundToolErrors(prompt)).toBe(prompt);
    expect(boundToolErrorText("z".repeat(toolErrorCharacterLimit))).toBe("z".repeat(toolErrorCharacterLimit));
  });

  test("bounds oversized JSON errors and provider-executed results deterministically", () => {
    const prompt = [
      { role: "assistant" as const, content: [
        { type: "tool-result" as const, toolCallId: "p", toolName: "web_search", output: { type: "error-json" as const, value: { detail: "q".repeat(9_000) } } },
      ] },
    ];
    const first = boundToolErrors(prompt);
    const second = boundToolErrors(prompt);
    expect(first).toEqual(second);
    const part = first[0]?.content[0];
    expect(part).toMatchObject({ output: { type: "error-text" } });
    expect(JSON.stringify(part).length).toBeLessThan(toolErrorCharacterLimit + 300);
  });
});
