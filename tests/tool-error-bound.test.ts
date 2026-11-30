import { describe, expect, test } from "bun:test";
import { generateText, isStepCount, jsonSchema, simulateReadableStream, streamText, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import recorded from "./fixtures/runaway-tool-error-2026-11-28.json";
import { reviewLaneCheckpointInputSchema } from "../agent/tools/review_lane_checkpoint";
import { reviewGatewayModel } from "../src/models/gateway-routing";
import { boundToolErrors, boundToolErrorText } from "../src/models/tool-error-bound";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type StreamPart = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};
const toolCallsFinish = { unified: "tool-calls" as const, raw: "tool_calls" };
const stopFinish = { unified: "stop" as const, raw: "stop" };

// A tool call whose input is an unterminated JSON string, like the one in the
// recorded fixture below.
const unparseableInput = `{"value":"${"x".repeat(60_000)}END`;

const probeTool = tool({
  inputSchema: jsonSchema({ type: "object", properties: { value: { type: "string" } }, required: ["value"] }),
  execute: async () => "ok",
});

type Step = { readonly toolName: string; readonly input: string } | "done";

// A model that plays one tool call or a final text per step, streamed as Eve
// calls it, or generated for the unwrapped baseline.
function scriptedModel(steps: readonly Step[], prompts: unknown[]) {
  let call = 0;
  const next = (prompt: unknown): Step => {
    prompts.push(structuredClone(prompt));
    const step = steps[Math.min(call, steps.length - 1)] ?? "done";
    call += 1;
    return step;
  };
  return new MockLanguageModelV4({
    modelId: "openai/gpt-6.2-sol",
    doStream: async (options) => {
      const step = next(options.prompt);
      const chunks: StreamPart[] = step === "done"
        ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "DONE" }, { type: "text-end", id: "t" },
          { type: "finish", finishReason: stopFinish, usage }]
        : [{ type: "tool-call", toolCallId: `c${call}`, toolName: step.toolName, input: step.input },
          { type: "finish", finishReason: toolCallsFinish, usage }];
      return { stream: simulateReadableStream({ chunks }) };
    },
    doGenerate: async (options): Promise<GenerateResult> => {
      const step = next(options.prompt);
      return step === "done"
        ? { content: [{ type: "text", text: "DONE" }], finishReason: stopFinish, usage, warnings: [] }
        : { content: [{ type: "tool-call", toolCallId: `c${call}`, toolName: step.toolName, input: step.input }],
          finishReason: toolCallsFinish, usage, warnings: [] };
    },
  });
}

function firstToolError(prompt: unknown): string {
  const messages = prompt as { role: string; content: { type: string; toolCallId: string; output: { type: string; value: string } }[] }[];
  const output = messages.flatMap(message => message.role === "tool" ? message.content : [])
    .find(part => part.type === "tool-result" && part.toolCallId === "c1")?.output;
  if (output?.type !== "error-text") throw new Error("Expected the first call's tool error in the prompt");
  return output.value;
}

const checkpointTool = tool({ inputSchema: reviewLaneCheckpointInputSchema, execute: async () => "ok" });

describe("tool error bound", () => {
  test("without the bound, the SDK echoes an unparseable tool call's whole input into the next prompt", async () => {
    const prompts: unknown[] = [];
    await generateText({
      model: scriptedModel([{ toolName: "probe", input: unparseableInput }, "done"], prompts),
      tools: { probe: probeTool }, prompt: "Call probe.", stopWhen: isStepCount(2),
    });
    expect(firstToolError(prompts[1]).length).toBeGreaterThan(60_000);
  });

  test("the review model bounds that echo on every later step, keeping the error's start, the input's end and the parse diagnostic", async () => {
    const prompts: unknown[] = [];
    const scripted = scriptedModel([{ toolName: "probe", input: unparseableInput }, { toolName: "probe", input: '{"value":"ok"}' }, "done"], prompts);
    const result = streamText({
      model: reviewGatewayModel("openai/gpt-6.2-sol", () => scripted),
      tools: { probe: probeTool }, prompt: "Call probe.", stopWhen: isStepCount(3),
    });
    expect(await result.text).toBe("DONE");
    expect(prompts).toHaveLength(3);
    const second = firstToolError(prompts[1]);
    expect(second.length).toBeLessThan(3_300);
    expect(second).toStartWith('AI_InvalidToolInputError: Invalid input for tool probe: AI_JSONParseError: JSON parsing failed: Text: {"value":"xxx');
    expect(second).toContain("characters of this tool error omitted");
    expect(second).toContain("xxxEND.\nError message: ");
    // Byte-identical on the next step, so the prompt cache keeps matching.
    expect(firstToolError(prompts[2])).toBe(second);
    // The stored conversation keeps the full error.
    expect(JSON.stringify((await result.steps)[0]?.response.messages).length).toBeGreaterThan(60_000);
  });

  test("keeps a schema mismatch's whole issue list for a real review tool and bounds only the echoed value", async () => {
    const input = JSON.stringify({
      operation: "write", axis: "not-a-review-axis",
      checkpoint: { notes: Array.from({ length: 400 }, (_, index) => `note ${index} ${"y".repeat(40)}`) },
    });
    const steps: Step[] = [{ toolName: "review_lane_checkpoint", input }, "done"];
    const raw: unknown[] = [];
    await generateText({ model: scriptedModel(steps, raw), tools: { review_lane_checkpoint: checkpointTool }, prompt: "Write.", stopWhen: isStepCount(2) });
    const full = firstToolError(raw[1]);
    const diagnostic = full.slice(full.lastIndexOf("\nError message: "));
    expect(full.length).toBeGreaterThan(4_000);
    expect(diagnostic).toContain("axis");

    const prompts: unknown[] = [];
    const scripted = scriptedModel(steps, prompts);
    await streamText({
      model: reviewGatewayModel("openai/gpt-6.2-sol", () => scripted),
      tools: { review_lane_checkpoint: checkpointTool }, prompt: "Write.", stopWhen: isStepCount(2),
    }).text;
    const bounded = firstToolError(prompts[1]);
    expect(bounded.length).toBeLessThan(full.length);
    expect(bounded.endsWith(diagnostic)).toBeTrue();
  });

  test("never changes the caller's messages", async () => {
    const huge = `AI_InvalidToolInputError: Invalid input for tool probe: AI_JSONParseError: JSON parsing failed: Text: ${"z".repeat(50_000)}.\nError message: bad`;
    const messages: ModelMessage[] = [
      { role: "user", content: "Call probe." },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "old", toolName: "probe", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "probe", output: { type: "error-text", value: huge } }] },
    ];
    const before = structuredClone(messages);
    const prompts: unknown[] = [];
    const scripted = scriptedModel(["done"], prompts);
    await streamText({ model: reviewGatewayModel("openai/gpt-6.2-sol", () => scripted), tools: { probe: probeTool }, messages }).text;
    expect(messages).toEqual(before);
    expect(JSON.stringify(prompts[0]).length).toBeLessThan(5_000);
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
    expect(boundToolErrorText("z".repeat(4_000))).toBe("z".repeat(4_000));
  });

  test("passes through every result that is not an SDK input echo, including provider-executed ones", () => {
    const longError = "E".repeat(20_000);
    const echo = `Type validation failed: Value: ${"v".repeat(20_000)}.\nError message: bad`;
    const prompt = [
      { role: "tool" as const, content: [
        { type: "tool-result" as const, toolCallId: "a", toolName: "read", output: { type: "error-text" as const, value: longError } },
        { type: "tool-result" as const, toolCallId: "b", toolName: "read", output: { type: "error-json" as const, value: { detail: longError } } },
      ] },
      { role: "assistant" as const, content: [
        { type: "tool-result" as const, toolCallId: "p", toolName: "web_search", output: { type: "error-text" as const, value: echo } },
      ] },
    ];
    expect(boundToolErrors(prompt)).toBe(prompt);
  });

  test("bounds the recorded 28 Nov echo to its start, end and diagnostic", () => {
    const value = recorded.head + "x".repeat(recorded.proseLength)
      + "\n".repeat(recorded.whitespaceLength - recorded.whitespaceTail.length) + recorded.whitespaceTail + recorded.diagnostic;
    expect(value.length).toBe(recorded.length);
    const bounded = boundToolErrorText(value);
    expect(bounded.length).toBeLessThan(3_300);
    expect(bounded).toStartWith(recorded.head);
    expect(bounded).toEndWith(recorded.whitespaceTail.slice(-600) + recorded.diagnostic);
    expect(bounded).toContain("characters of this tool error omitted");
  });

  test("splits at the SDK's diagnostic even when the echoed input contains the marker", () => {
    const value = `Invalid input for tool probe: AI_JSONParseError: JSON parsing failed: Text: ${"a".repeat(5_000)}\nError message: fake${"b".repeat(5_000)}.\nError message: real diagnostic`;
    const bounded = boundToolErrorText(value);
    expect(bounded).toEndWith(`${"b".repeat(599)}.\nError message: real diagnostic`);
    expect(bounded.length).toBeLessThan(3_200);
  });

  test("keeps the exact start and end of the echo and of an oversized diagnostic", () => {
    const echo = `Type validation failed: Value: ${"0123456789".repeat(1_000)}`;
    const diagnostic = `\nError message: ${"issue ".repeat(5_000)}END`;
    const bounded = boundToolErrorText(echo + diagnostic);
    expect(bounded.slice(0, 2_400)).toBe(echo.slice(0, 2_400));
    const echoTail = bounded.indexOf(echo.slice(-600) + diagnostic.slice(0, 50));
    expect(echoTail).toBeGreaterThan(2_400);
    const rest = bounded.slice(echoTail + 600);
    expect(rest.slice(0, 12_000)).toBe(diagnostic.slice(0, 12_000));
    expect(rest).toEndWith(diagnostic.slice(-3_000));
    expect(rest).toContain("characters of this tool error omitted");
    expect(rest.length).toBeLessThan(15_100);
    // The threshold and the diagnostic limit are inclusive.
    const atThreshold = `Text: ${"t".repeat(3_950)}.\nError message: ${"d".repeat(4_000 - 3_973)}`;
    expect(atThreshold.length).toBe(4_000);
    expect(boundToolErrorText(atThreshold)).toBe(atThreshold);
    const fullDiagnostic = `\nError message: ${"i".repeat(16_000 - 16)}`;
    expect(fullDiagnostic.length).toBe(16_000);
    expect(boundToolErrorText(`Text: ${"t".repeat(10_000)}${fullDiagnostic}`)).toEndWith(fullDiagnostic);
    expect(boundToolErrorText(`Text: ${"t".repeat(10_000)}${fullDiagnostic}i`)).not.toEndWith(`${fullDiagnostic}i`.slice(0, 13_000));
    // Just over the threshold, where clipping would omit too little, the text stays as it is.
    const small = `Text: ${"s".repeat(3_000)}.\nError message: ${"d".repeat(1_000)}`;
    expect(boundToolErrorText(small)).toBe(small);
  });

  test("never splits a surrogate pair at either cut", () => {
    const emoji = "\u{1F600}";
    for (let offset = -3; offset <= 3; offset += 1) {
      for (const value of [
        `${"a".repeat(2_000 + offset)}${emoji.repeat(1_000)}${"a".repeat(20_000)}\nError message: bad`,
        `${"a".repeat(20_000)}${emoji.repeat(1_000)}${"a".repeat(offset + 3)}\nError message: bad`,
        `Text: x\nError message: ${"d".repeat(12_000 + offset)}${emoji.repeat(3_000)}${"d".repeat(10_000)}`,
        `${"a".repeat(2_400 + offset)}${emoji.repeat(500)}${"b".repeat(9_000)}${emoji.repeat(400)}${"c".repeat(offset + 3)}\nError message: bad`,
      ]) {
        const bounded = boundToolErrorText(value);
        expect(bounded.length).toBeLessThan(value.length);
        // A lone surrogate, which String#isWellFormed (ES2024, beyond this repo's lib) would reject.
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bounded)).toBeFalse();
      }
    }
  });
});
