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

// The starts of the two errors the SDK renders for invalid tool input.
const parseEcho = "AI_InvalidToolInputError: Invalid input for tool probe: AI_JSONParseError: JSON parsing failed: Text: ";
const schemaEcho = "AI_InvalidToolInputError: Invalid input for tool probe: AI_TypeValidationError: Type validation failed: Value: ";

// The first call's tool call as the model sees it on a later step.
function firstToolCall(prompt: unknown): unknown {
  const messages = prompt as { role: string; content: { type: string; toolCallId: string; input: unknown }[] }[];
  return messages.flatMap(message => message.role === "assistant" ? message.content : [])
    .find(part => part.type === "tool-call" && part.toolCallId === "c1")?.input;
}

// The first call's tool error as the SDK stored it in the step's response messages.
function storedToolError(messages: readonly unknown[] | undefined): string | undefined {
  const parts = (messages ?? []) as { role: string; content: { type: string; toolCallId: string; output: { type: string; value: string } }[] }[];
  const output = parts.flatMap(message => message.role === "tool" ? message.content : [])
    .find(part => part.type === "tool-result" && part.toolCallId === "c1")?.output;
  return output?.type === "error-text" ? output.value : undefined;
}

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
    const unwrapped: unknown[] = [];
    await generateText({
      model: scriptedModel([{ toolName: "probe", input: unparseableInput }, "done"], unwrapped),
      tools: { probe: probeTool }, prompt: "Call probe.", stopWhen: isStepCount(2),
    });
    const fullError = firstToolError(unwrapped[1]);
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
    // The whole parse diagnostic is forwarded: the SDK renders the echo as the
    // input then ".", so the diagnostic is what follows it.
    const echoed = `${parseEcho}${unparseableInput}.`;
    expect(fullError.startsWith(echoed)).toBeTrue();
    const diagnostic = fullError.slice(echoed.length);
    expect(diagnostic.length).toBeGreaterThan("\nError message: ".length);
    expect(second).toEndWith(diagnostic);
    // Byte-identical on the next step.
    expect(firstToolError(prompts[2])).toBe(second);
    // The stored conversation keeps the full error, and the model's own call
    // carries none of the unparseable input: the SDK stores it as {}.
    expect(storedToolError((await result.steps)[0]?.response.messages)).toBe(fullError);
    expect(firstToolCall(prompts[1])).toEqual({});
    expect(firstToolCall(prompts[2])).toEqual({});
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
    // The SDK renders the echo as the serialized value then ".", so the
    // diagnostic is what follows it, found without the bound's marker search.
    const echoed = `AI_InvalidToolInputError: Invalid input for tool review_lane_checkpoint: AI_TypeValidationError: Type validation failed: Value: ${JSON.stringify(JSON.parse(input))}.`;
    expect(full.startsWith(echoed)).toBeTrue();
    const diagnostic = full.slice(echoed.length);
    expect(diagnostic).toStartWith("\nError message: ");
    expect(full.length).toBeGreaterThan(4_000);
    expect(diagnostic).toContain("axis");

    const prompts: unknown[] = [];
    const scripted = scriptedModel(steps, prompts);
    const result = streamText({
      model: reviewGatewayModel("openai/gpt-6.2-sol", () => scripted),
      tools: { review_lane_checkpoint: checkpointTool }, prompt: "Write.", stopWhen: isStepCount(2),
    });
    await result.text;
    const bounded = firstToolError(prompts[1]);
    expect(bounded.length).toBeLessThan(full.length);
    expect(bounded.endsWith(diagnostic)).toBeTrue();
    // The stored conversation keeps the full error.
    expect(storedToolError((await result.steps)[0]?.response.messages)).toBe(full);
    // Input that parses stays whole in the model's own call, which is sent unchanged.
    expect(firstToolCall(prompts[1])).toEqual(JSON.parse(input));
  });

  test("never changes the caller's messages", async () => {
    const huge = `${parseEcho}${"z".repeat(50_000)}.\nError message: bad`;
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
    const echo = `${schemaEcho}${"v".repeat(20_000)}.\nError message: bad`;
    // A tool's own error that happens to contain the SDK's diagnostic marker,
    // and an echo without the SDK's InvalidToolInputError wrapper.
    const ordinary = `Retry 1 failed: ${"r".repeat(8_000)}\nError message: upstream timeout`;
    const unwrappedEcho = `Type validation failed: Value: ${"v".repeat(20_000)}.\nError message: bad`;
    const prompt = [
      { role: "tool" as const, content: [
        { type: "tool-result" as const, toolCallId: "a", toolName: "read", output: { type: "error-text" as const, value: longError } },
        { type: "tool-result" as const, toolCallId: "b", toolName: "read", output: { type: "error-json" as const, value: { detail: longError } } },
        { type: "tool-result" as const, toolCallId: "c", toolName: "read", output: { type: "error-text" as const, value: ordinary } },
        { type: "tool-result" as const, toolCallId: "d", toolName: "read", output: { type: "error-text" as const, value: unwrappedEcho } },
      ] },
      { role: "assistant" as const, content: [
        { type: "tool-result" as const, toolCallId: "p", toolName: "web_search", output: { type: "error-text" as const, value: echo } },
      ] },
    ];
    const before = structuredClone(prompt);
    expect(boundToolErrors(prompt)).toBe(prompt);
    // Nothing was changed in place either.
    expect(prompt).toEqual(before);
  });

  test("keeps the other results of a tool message, in order, when it clips one", () => {
    const echo = `${parseEcho}${"z".repeat(20_000)}.\nError message: bad`;
    const prompt = [
      { role: "tool" as const, content: [
        { type: "tool-result" as const, toolCallId: "a", toolName: "read", output: { type: "text" as const, value: "first" } },
        { type: "tool-result" as const, toolCallId: "b", toolName: "probe", output: { type: "error-text" as const, value: echo } },
        { type: "tool-result" as const, toolCallId: "c", toolName: "read", output: { type: "text" as const, value: "third" } },
      ] },
    ];
    const before = structuredClone(prompt);
    const bounded = boundToolErrors(prompt);
    expect(prompt).toEqual(before);
    const parts = bounded[0]?.content as typeof prompt[0]["content"];
    expect(parts.map(part => part.toolCallId)).toEqual(["a", "b", "c"]);
    expect(parts[0]).toBe(prompt[0]!.content[0]!);
    expect(parts[2]).toBe(prompt[0]!.content[2]!);
    expect(parts[1]?.output.value).toBe(boundToolErrorText(echo));
    expect(parts[1]?.output.value.length).toBeLessThan(echo.length);
  });

  test("keeps at most the stated UTF-16 widths when every character is outside the BMP", () => {
    const emoji = "\u{1F600}";
    const echo = `${parseEcho}${emoji.repeat(5_000)}`;
    const diagnostic = `\nError message: ${emoji.repeat(10_000)}`;
    const bounded = boundToolErrorText(echo + diagnostic);
    const notice = /\n\[… \d+ characters of this tool error omitted …\]\n/g;
    const segments = bounded.split(notice);
    expect(segments).toHaveLength(3);
    const [echoHead, middle, diagnosticTail] = segments as [string, string, string];
    const split = middle.indexOf("\nError message: ");
    const [echoTail, diagnosticHead] = [middle.slice(0, split), middle.slice(split)];
    // Each kept piece is the exact start or end of its segment, at most its
    // width, and one unit less only where a pair straddles the cut.
    for (const [piece, width, source, atStart] of [
      [echoHead, 2_400, echo, true], [echoTail, 600, echo, false],
      [diagnosticHead, 12_000, diagnostic, true], [diagnosticTail, 3_000, diagnostic, false],
    ] as const) {
      expect(width - piece.length).toBeGreaterThanOrEqual(0);
      expect(width - piece.length).toBeLessThanOrEqual(1);
      expect(atStart ? source.startsWith(piece) : source.endsWith(piece)).toBeTrue();
    }
  });

  test("counts both limits in UTF-16 code units, as JavaScript string length does", () => {
    const emoji = "\u{1F600}";
    // 4,001 code units but 4,000 code points: over the threshold, so the echo is cut.
    const overThreshold = `${parseEcho}${"t".repeat(3_000)}${emoji}${"t".repeat(4_001 - parseEcho.length - 3_002 - 120)}\nError message: ${"d".repeat(120 - 16)}`;
    expect(overThreshold.length).toBe(4_001);
    expect([...overThreshold].length).toBe(4_000);
    expect(boundToolErrorText(overThreshold)).toContain("characters of this tool error omitted");
    // A 16,001-unit diagnostic of 16,000 code points: over the limit, so its middle is cut.
    const diagnostic = `\nError message: ${"d".repeat(10_000)}${emoji}${"d".repeat(16_001 - 16 - 10_002)}`;
    expect(diagnostic.length).toBe(16_001);
    expect([...diagnostic].length).toBe(16_000);
    const cut = boundToolErrorText(`${parseEcho}${"t".repeat(5_000)}${diagnostic}`);
    expect(cut).not.toEndWith(diagnostic);
    expect(cut.endsWith(diagnostic.slice(-3_000))).toBeTrue();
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
    const value = `${parseEcho}${"a".repeat(5_000)}\nError message: fake${"b".repeat(5_000)}.\nError message: real diagnostic`;
    const bounded = boundToolErrorText(value);
    expect(bounded).toEndWith(`${"b".repeat(599)}.\nError message: real diagnostic`);
    expect(bounded.length).toBeLessThan(3_200);
  });

  test("keeps the exact start and end of the echo and of an oversized diagnostic", () => {
    const echo = `${schemaEcho}${"0123456789".repeat(1_000)}`;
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
  });

  test("applies the threshold, the diagnostic limit and the minimum saving inclusively", () => {
    const sized = (total: number, diagnosticLength: number) => {
      const diagnostic = `\nError message: ${"d".repeat(diagnosticLength - 16)}`;
      return `${parseEcho}${"t".repeat(total - parseEcho.length - diagnostic.length)}${diagnostic}`;
    };
    // At the threshold nothing changes; one character over, the echo is cut.
    expect(sized(4_000, 100).length).toBe(4_000);
    expect(boundToolErrorText(sized(4_000, 100))).toBe(sized(4_000, 100));
    expect(boundToolErrorText(sized(4_001, 100))).toContain("characters of this tool error omitted");
    // Over the threshold, an echo the cut would shorten by fewer than 100 characters stays whole.
    const justOver = sized(4_001, 1_000);
    expect(boundToolErrorText(justOver)).toBe(justOver);
    const short = sized(3_099 + 1_000, 1_000);
    expect(boundToolErrorText(short)).toBe(short);
    const saving = sized(3_100 + 1_000, 1_000);
    expect(boundToolErrorText(saving)).toContain("100 characters of this tool error omitted");
    // A diagnostic of exactly 16,000 characters is kept whole.
    const atLimit = sized(30_000, 16_000);
    expect(boundToolErrorText(atLimit)).toEndWith(atLimit.slice(-16_000));
    // One character over, its middle goes and its head and tail stay.
    const overLimit = `${parseEcho}${"t".repeat(10_000)}\nError message: ${"H".repeat(12_000 - 16)}${"M".repeat(1_001)}${"T".repeat(3_000)}`;
    const cut = boundToolErrorText(overLimit);
    expect(cut).not.toContain("M");
    expect(cut).toContain(`\nError message: ${"H".repeat(12_000 - 16)}\n[…`);
    expect(cut).toEndWith(`…]\n${"T".repeat(3_000)}`);
  });

  test("never splits a surrogate pair at either cut", () => {
    const emoji = "\u{1F600}";
    for (let offset = -3; offset <= 3; offset += 1) {
      const p = parseEcho;
      for (const value of [
        `${p}${"a".repeat(2_000 - p.length + offset)}${emoji.repeat(1_000)}${"a".repeat(20_000)}\nError message: bad`,
        `${p}${"a".repeat(20_000)}${emoji.repeat(1_000)}${"a".repeat(offset + 3)}\nError message: bad`,
        // The diagnostic's head cut at 12,000 units, counted from its "\nError message: " marker.
        `${p}x\nError message: ${"d".repeat(12_000 - 16 + offset)}${emoji.repeat(3_000)}${"d".repeat(10_000)}`,
        // A supplementary character right where the diagnostic's last 3,000 characters start.
        `${p}x\nError message: ${"d".repeat(14_000)}${emoji.repeat(3)}${"d".repeat(2_999 + offset)}`,
        `${p}${"a".repeat(2_400 - p.length + offset)}${emoji.repeat(500)}${"b".repeat(9_000)}${emoji.repeat(400)}${"c".repeat(offset + 3)}\nError message: bad`,
      ]) {
        const bounded = boundToolErrorText(value);
        expect(bounded.length).toBeLessThan(value.length);
        // A lone surrogate, which String#isWellFormed (ES2024, beyond this repo's lib) would reject.
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bounded)).toBeFalse();
      }
    }
  });
});
