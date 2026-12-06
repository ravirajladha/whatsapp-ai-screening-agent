// The screening agent: a small manual tool-use loop on the Claude Messages API.
// Each inbound WhatsApp message is one "turn": we load the stored history,
// append the candidate's text, call Claude until it replies with text, and
// persist the history again. When Claude has every answer it calls the
// `record_screening_result` tool; we validate the input, apply the knockout
// rules in code, save the result, and let Claude send the closing message.
import type Anthropic from "@anthropic-ai/sdk";
import type { JobConfig } from "./config.js";
import type { Store } from "./db.js";
import { applyKnockouts, type Answers } from "./knockout.js";

/** The one SDK method the agent needs. Tests pass a fake with the same shape. */
export interface MessagesApi {
  create(
    params: Anthropic.Beta.MessageCreateParamsNonStreaming,
  ): Promise<Anthropic.Beta.BetaMessage>;
}

export interface AgentOptions {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  maxSteps?: number; // safety cap on model calls per inbound message
}

export const TOOL_NAME = "record_screening_result";
const WHATSAPP_LIMIT = 1600; // Twilio's maximum WhatsApp message body length

/** Builds the tool schema from the job config, one typed field per question. */
export function buildScreeningTool(job: JobConfig): Anthropic.Beta.BetaTool {
  const answerProps: Record<string, unknown> = {};
  for (const q of job.questions) {
    // null lets the agent record a question the candidate refused to answer.
    answerProps[q.id] = { anyOf: [{ type: q.type }, { type: "null" }], description: q.ask };
  }
  return {
    name: TOOL_NAME,
    description:
      "Record the final screening result once every screening question has a clear answer " +
      "(or the candidate has clearly declined to answer). Call it exactly once per candidate.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["answers", "score", "passed", "reason"],
      properties: {
        answers: {
          type: "object",
          additionalProperties: false,
          required: job.questions.map((q) => q.id),
          properties: answerProps,
        },
        score: { type: "integer", description: "Overall fit for the role, 0 to 100." },
        passed: { type: "boolean", description: "Whether the candidate should move to the next round." },
        reason: { type: "string", description: "One or two sentences explaining the decision." },
      },
    },
  };
}

export function buildSystemPrompt(job: JobConfig): string {
  const questions = job.questions.map((q, i) => `${i + 1}. [${q.id}] (${q.type}) ${q.ask}`).join("\n");
  const rules = job.knockouts.map((k) => `- ${k.reason}`).join("\n") || "- none";
  return `You are ${job.agent_name}, a friendly recruiting assistant for ${job.company}, screening candidates on WhatsApp for the role "${job.role}" (${job.location}).

Your job: collect an answer to each screening question below, then call the ${TOOL_NAME} tool.

Screening questions:
${questions}

Hard requirements (checked again in code after you record the result):
${rules}
A score of ${job.pass_score} or more is needed to pass.

How to run the chat:
- On the first message, greet the candidate in one line, say who you are and which role this is, then ask question 1.
- Ask one question per message, in order. Keep messages short and plain; this is WhatsApp.
- Candidates answer in free text ("2.5 yrs", "around 15 lakhs", "1 month notice"). Convert to the question's type: numbers as plain numbers (1 month = 30 days, "15L" = 15), booleans as true/false.
- If an answer is unclear or does not answer the question, ask one short follow-up. If they decline, record null and move on.
- If the candidate asks about the role, answer briefly from the details above; do not invent salary, benefits or other facts you were not given.
- Do not tell the candidate their score or whether they passed. When the tool returns, thank them and say the hiring team will get back to them.`;
}

/** Checks the tool input against the shape we asked for. Returns an error string or null. */
function validateToolInput(job: JobConfig, input: unknown): string | null {
  const i = input as { answers?: Answers; score?: unknown; passed?: unknown; reason?: unknown };
  if (!i || typeof i !== "object" || !i.answers || typeof i.answers !== "object") return "answers is required";
  for (const q of job.questions) {
    const v = i.answers[q.id];
    if (v !== null && typeof v !== q.type) return `answers.${q.id} must be a ${q.type} or null`;
  }
  if (typeof i.score !== "number") return "score must be a number";
  if (typeof i.passed !== "boolean") return "passed must be a boolean";
  if (typeof i.reason !== "string") return "reason must be a string";
  return null;
}

export class ScreeningAgent {
  private tool: Anthropic.Beta.BetaTool;
  private system: string;

  constructor(
    private api: MessagesApi,
    private store: Store,
    private job: JobConfig,
    private opts: AgentOptions,
  ) {
    this.tool = buildScreeningTool(job);
    this.system = buildSystemPrompt(job);
  }

  /** Handles one inbound message from `phone` and returns the reply text. */
  async handleMessage(phone: string, text: string): Promise<string> {
    let body = text.trim();
    if (body.toUpperCase() === "RESTART") {
      this.store.reset(phone);
      body = "Hi";
    }

    const convo = this.store.getConversation(phone);
    if (convo.status === "completed") {
      return `Thanks, your screening for ${this.job.role} is complete and the hiring team will be in touch. Reply RESTART to start over.`;
    }
    if (!body) return "Sorry, I can only read text messages for now. Please type your answer.";

    convo.messages.push({ role: "user", content: body });
    let reply = "";

    for (let step = 0; step < (this.opts.maxSteps ?? 4); step++) {
      const response = await this.api.create({
        model: this.opts.model,
        max_tokens: 16000,
        system: this.system,
        tools: [this.tool],
        tool_choice: { type: "auto" },
        output_config: { effort: this.opts.effort },
        cache_control: { type: "ephemeral" }, // caches the growing history prefix
        // If the model declines on policy grounds, the API retries on a
        // server-chosen fallback model inside the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages: convo.messages,
      });
      // Append the content unchanged (thinking blocks included); the API
      // expects earlier turns to be replayed exactly as it returned them.
      convo.messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "refusal") {
        reply = "Sorry, I can't help with that here. Could you answer the screening question instead?";
        break;
      }

      const toolUses = response.content.filter(
        (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
      );
      reply = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (toolUses.length === 0) break;

      // Every tool_use needs a tool_result, all in one user message.
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = toolUses.map((use) => {
        if (use.name !== TOOL_NAME) {
          return { type: "tool_result", tool_use_id: use.id, content: `Unknown tool ${use.name}`, is_error: true };
        }
        const error = validateToolInput(this.job, use.input);
        if (error) return { type: "tool_result", tool_use_id: use.id, content: error, is_error: true };
        return { type: "tool_result", tool_use_id: use.id, content: this.recordResult(phone, use.input) };
      });
      if (results.every((r) => !r.is_error)) convo.status = "completed";
      convo.messages.push({ role: "user", content: results });
    }

    this.store.saveConversation(convo);
    if (!reply) reply = "Thanks! Give me a moment and send your last answer again, please.";
    return reply.slice(0, WHATSAPP_LIMIT);
  }

  /** Applies knockout rules on top of the model's decision and saves the row. */
  private recordResult(phone: string, input: unknown): string {
    const { answers, score, passed, reason } = input as {
      answers: Answers;
      score: number;
      passed: boolean;
      reason: string;
    };
    const knockout = applyKnockouts(this.job.knockouts, answers);
    const clamped = Math.max(0, Math.min(100, score));
    const finalPassed = passed && knockout.passed && clamped >= this.job.pass_score;
    const finalReason = knockout.passed ? reason : `Knockout: ${knockout.failed.join("; ")}. ${reason}`;
    this.store.saveResult({
      phone,
      answers,
      score: clamped,
      passed: finalPassed,
      reason: finalReason,
      model_passed: passed,
      knockout_failures: knockout.failed,
    });
    return "Saved. Now thank the candidate and close the conversation.";
  }
}
