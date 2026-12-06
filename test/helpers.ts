// Test helpers: a scripted stand-in for client.beta.messages (no network).
import type Anthropic from "@anthropic-ai/sdk";
import type { MessagesApi } from "../src/agent.js";
import { validateConfig, type JobConfig } from "../src/config.js";

type Block = Anthropic.Beta.BetaContentBlock;

export function fakeMessage(content: Block[], stop_reason: Anthropic.Beta.BetaStopReason): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  } as unknown as Anthropic.Beta.BetaMessage;
}

export const text = (t: string) => fakeMessage([{ type: "text", text: t, citations: null } as Block], "end_turn");

export const toolCall = (input: unknown, id = "toolu_1") =>
  fakeMessage(
    [{ type: "tool_use", id, name: "record_screening_result", input } as unknown as Block],
    "tool_use",
  );

/** Returns the scripted responses in order and records every request it got. */
export class ScriptedApi implements MessagesApi {
  calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  constructor(private responses: Anthropic.Beta.BetaMessage[]) {}
  async create(params: Anthropic.Beta.MessageCreateParamsNonStreaming) {
    // Deep-copy so later mutation of the history does not change what we recorded.
    this.calls.push(structuredClone(params));
    const next = this.responses.shift();
    if (!next) throw new Error("ScriptedApi: no more responses");
    return next;
  }
}

export const testJob: JobConfig = validateConfig({
  company: "Test Co",
  role: "Backend Engineer",
  location: "Bengaluru",
  agent_name: "Asha",
  pass_score: 60,
  questions: [
    { id: "years_experience", type: "number", ask: "Years of experience?" },
    { id: "notice_period_days", type: "number", ask: "Notice period in days?" },
    { id: "open_to_hybrid", type: "boolean", ask: "Okay with hybrid?" },
  ],
  knockouts: [
    { field: "years_experience", op: "gte", value: 1, reason: "Needs 1+ years" },
    { field: "notice_period_days", op: "lte", value: 60, reason: "Notice period too long" },
    { field: "open_to_hybrid", op: "eq", value: true, reason: "Must be okay with hybrid" },
  ],
});
