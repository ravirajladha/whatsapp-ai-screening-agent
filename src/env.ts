// Reads environment settings shared by the server and the simulator.
import Anthropic from "@anthropic-ai/sdk";
import type { AgentOptions } from "./agent.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function agentOptionsFromEnv(): AgentOptions {
  const effort = (process.env.ANTHROPIC_EFFORT ?? "low") as AgentOptions["effort"];
  if (!EFFORTS.includes(effort)) throw new Error(`ANTHROPIC_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return { model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5", effort };
}

/** The real Claude client. Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile. */
export function messagesApiFromEnv() {
  return new Anthropic().beta.messages;
}
