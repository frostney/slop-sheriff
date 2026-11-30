import type { LanguageModelMiddleware } from "ai";

// When a model emits a tool call whose input is not valid JSON, the AI SDK
// records the call with input `{}` and returns a tool error whose message
// embeds the whole raw input ("Invalid input for tool X: JSON parsing failed:
// Text: …"). Eve keeps that error in the session history, so every later step
// re-sends the model's broken output. On 28 Nov a 400,000-character error was
// re-sent on each step of a review lane (#52).
//
// This bounds the copy sent to the model, not the work: the error keeps its
// start, which names the tool and the parse failure, and its end. The history
// Eve stores is unchanged, and the clip is deterministic, so every step sends
// the same bytes and the provider's prompt cache keeps matching.

export const toolErrorCharacterLimit = 4_000;
const keptHead = 3_000;
const keptTail = 800;

export function boundToolErrorText(value: string): string {
  if (value.length <= toolErrorCharacterLimit) return value;
  const omitted = value.length - keptHead - keptTail;
  return `${value.slice(0, keptHead)}\n[… ${omitted} characters of this tool error omitted …]\n${value.slice(-keptTail)}`;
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
    return text.length <= toolErrorCharacterLimit
      ? output
      : { type: "error-text", value: boundToolErrorText(text) };
  }
  return output;
}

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
