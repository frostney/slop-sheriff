import type { LanguageModelMiddleware } from "ai";

// When a model's tool call input does not parse as JSON, or does not match the
// tool's schema, the AI SDK returns a tool error whose message repeats the
// whole input before its diagnostic:
//   "AI_InvalidToolInputError: Invalid input for tool X: AI_JSONParseError:
//    JSON parsing failed: Text: <input>.\nError message: <parse error>"
// and likewise "Type validation failed: Value: <input>.\nError message:
// <issues>" for a schema mismatch. Eve keeps that error in the session history,
// so every later step re-sends the model's own input. On 28 Nov, while
// reviewing PR #52, a 400,000-character echo was re-sent on every step of one
// review lane.
//
// This bounds the copy sent to the model, not the work. The echoed input keeps
// its start and end; the diagnostic after the last "Error message:" is kept
// whole unless it is itself very long. The history Eve stores is unchanged, and
// the bound is deterministic, so every step sends the same bytes and the
// provider's prompt cache keeps matching.

export const toolErrorCharacterLimit = 4_000;
const echoHead = 2_400;
const echoTail = 600;
const diagnosticLimit = 16_000;
const diagnosticHead = 12_000;
const diagnosticTail = 3_000;
const diagnosticMarker = "\nError message: ";

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Keeps `head` and `tail` characters of `text`, never splitting a surrogate pair. */
function clipMiddle(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text;
  let headEnd = head;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - tail;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return `${text.slice(0, headEnd)}\n[… ${tailStart - headEnd} characters of this tool error omitted …]\n${text.slice(tailStart)}`;
}

export function boundToolErrorText(value: string): string {
  if (value.length <= toolErrorCharacterLimit) return value;
  const split = value.lastIndexOf(diagnosticMarker);
  if (split < 0) return clipMiddle(value, echoHead + echoTail / 2, echoTail * 2);
  const echo = value.slice(0, split);
  const diagnostic = value.slice(split);
  return clipMiddle(echo, echoHead, echoTail)
    + (diagnostic.length <= diagnosticLimit ? diagnostic : clipMiddle(diagnostic, diagnosticHead, diagnosticTail));
}

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];
type ToolOutput = Extract<Prompt[number]["content"][number], { type: "tool-result" }>["output"];

function boundOutput(output: ToolOutput): ToolOutput {
  if (output.type === "error-text") {
    const value = boundToolErrorText(output.value);
    return value === output.value ? output : { ...output, value };
  }
  if (output.type === "error-json") {
    const text = JSON.stringify(output.value) ?? "";
    if (text.length <= toolErrorCharacterLimit) return output;
    const { value: _value, ...rest } = output;
    return { ...rest, type: "error-text", value: boundToolErrorText(text) };
  }
  return output;
}

/** Returns `prompt` itself when nothing needs bounding; never mutates it. */
export function boundToolErrors(prompt: Prompt): Prompt {
  let changed = false;
  const bounded = prompt.map((message) => {
    if (message.role !== "tool" && message.role !== "assistant") return message;
    let messageChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const output = boundOutput(part.output);
      if (output === part.output) return part;
      messageChanged = true;
      return { ...part, output };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content } as typeof message;
  });
  return changed ? bounded : prompt;
}

export const toolErrorBoundMiddleware: LanguageModelMiddleware = {
  async transformParams({ params }) {
    const prompt = boundToolErrors(params.prompt);
    return prompt === params.prompt ? params : { ...params, prompt };
  },
};
