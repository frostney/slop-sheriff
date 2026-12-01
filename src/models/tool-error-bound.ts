import type { LanguageModelMiddleware } from "ai";

// When a model's tool call input does not parse as JSON, or does not match the
// tool's schema, the AI SDK returns a tool error whose message repeats the
// whole input before its diagnostic:
//   "AI_InvalidToolInputError: Invalid input for tool X: AI_JSONParseError:
//    JSON parsing failed: Text: <input>.\nError message: <parse error>"
// and likewise "Type validation failed: Value: <input>.\nError message:
// <issues>" for a schema mismatch. Eve keeps that error in the session history,
// so every later step re-sends the model's own input. On 28 Nov, while
// reviewing PR #52, one review lane re-sent a 642,832-character error
// (tests/fixtures/runaway-tool-error-2026-11-28.json) on every later step.
//
// This bounds only that echo in the copy sent to the model, not the work.
// Only a tool message's error text that starts the way the SDK renders that
// error, and ends with its "Error message:" diagnostic, is changed: the echoed
// input before the diagnostic keeps at most its first 2,400 and last 600
// characters, and the diagnostic is kept whole up to 16,000 characters, beyond
// which it keeps at most its first 12,000 and last 3,000. A cut that would
// omit fewer than 100 characters is not made. Every other result passes
// through unchanged, including other tool errors and provider-executed results
// in assistant messages, whose output types providers restrict. The history
// Eve stores is unchanged, and the bound is deterministic, so the error is
// sent as the same bytes on every step and does not by itself break a prompt
// prefix the provider could otherwise cache.

/** Tool errors up to this length are never changed. */
export const toolErrorBoundThreshold = 4_000;
const echoHead = 2_400;
const echoTail = 600;
const diagnosticLimit = 16_000;
const diagnosticHead = 12_000;
const diagnosticTail = 3_000;
const diagnosticMarker = "\nError message: ";
// How the AI SDK renders an InvalidToolInputError whose cause is unparseable
// JSON or a schema mismatch (observed with ai 7.0.97, and in the 28 Nov
// fixture). Providers limit tool names to letters, digits, "_" and "-"; any
// name without a space or colon is accepted.
const sdkInputEcho = /^AI_InvalidToolInputError: Invalid input for tool [^\s:]+: AI_(?:JSONParseError: JSON parsing failed: Text: |TypeValidationError: Type validation failed: Value: )/;
// Clip only when it omits at least this many characters; the omission notice
// itself takes about 50.
const minimumSaving = 100;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Keeps `head` and `tail` characters of `text`, never splitting a surrogate pair. */
function clipMiddle(text: string, head: number, tail: number): string {
  if (text.length < head + tail + minimumSaving) return text;
  let headEnd = head;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - tail;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return `${text.slice(0, headEnd)}\n[… ${tailStart - headEnd} characters of this tool error omitted …]\n${text.slice(tailStart)}`;
}

/** Bounds an SDK tool-input error's echoed input; returns any other text unchanged. */
export function boundToolErrorText(value: string): string {
  if (value.length <= toolErrorBoundThreshold || !sdkInputEcho.test(value)) return value;
  // The diagnostic follows the echo, so the last marker is the SDK's, even
  // when the echoed input itself contains the marker text.
  const split = value.lastIndexOf(diagnosticMarker);
  if (split < 0) return value;
  const echo = value.slice(0, split);
  const diagnostic = value.slice(split);
  return clipMiddle(echo, echoHead, echoTail)
    + (diagnostic.length <= diagnosticLimit ? diagnostic : clipMiddle(diagnostic, diagnosticHead, diagnosticTail));
}

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];

/** Returns `prompt` itself when nothing needs bounding; never mutates it. */
export function boundToolErrors(prompt: Prompt): Prompt {
  let changed = false;
  const bounded = prompt.map((message) => {
    if (message.role !== "tool") return message;
    let messageChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || part.output.type !== "error-text") return part;
      const value = boundToolErrorText(part.output.value);
      if (value === part.output.value) return part;
      messageChanged = true;
      return { ...part, output: { ...part.output, value } };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? bounded : prompt;
}

export const toolErrorBoundMiddleware: LanguageModelMiddleware = {
  async transformParams({ params }) {
    const prompt = boundToolErrors(params.prompt);
    return prompt === params.prompt ? params : { ...params, prompt };
  },
};
