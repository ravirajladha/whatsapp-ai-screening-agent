// Loads and validates the job screening config (YAML or JSON).
import { readFileSync } from "node:fs";
import { parse } from "yaml";

export type AnswerType = "number" | "string" | "boolean";

export interface Question {
  id: string;
  type: AnswerType;
  ask: string;
}

export interface KnockoutRule {
  field: string;
  op: "gte" | "lte" | "eq" | "in";
  value: number | string | boolean | Array<number | string | boolean>;
  reason: string;
}

export interface JobConfig {
  company: string;
  role: string;
  location: string;
  agent_name: string;
  questions: Question[];
  knockouts: KnockoutRule[];
  pass_score: number;
}

const ID_PATTERN = /^[a-z][a-z0-9_]*$/;

/** Throws a readable error if the config is malformed, so mistakes show up at startup. */
export function validateConfig(raw: unknown): JobConfig {
  const c = raw as Partial<JobConfig>;
  for (const key of ["company", "role", "location", "agent_name"] as const) {
    if (typeof c[key] !== "string" || !c[key]) throw new Error(`job config: "${key}" must be a non-empty string`);
  }
  if (!Array.isArray(c.questions) || c.questions.length === 0) {
    throw new Error("job config: \"questions\" must be a non-empty list");
  }
  const ids = new Set<string>();
  for (const q of c.questions) {
    if (!ID_PATTERN.test(q.id)) throw new Error(`job config: bad question id "${q.id}" (use snake_case)`);
    if (!["number", "string", "boolean"].includes(q.type)) throw new Error(`job config: bad type for "${q.id}"`);
    if (ids.has(q.id)) throw new Error(`job config: duplicate question id "${q.id}"`);
    ids.add(q.id);
  }
  const knockouts = c.knockouts ?? [];
  for (const k of knockouts) {
    if (!ids.has(k.field)) throw new Error(`job config: knockout field "${k.field}" is not a question id`);
    if (!["gte", "lte", "eq", "in"].includes(k.op)) throw new Error(`job config: bad knockout op "${k.op}"`);
  }
  return { ...(c as JobConfig), knockouts, pass_score: c.pass_score ?? 60 };
}

export function loadJobConfig(path: string): JobConfig {
  const text = readFileSync(path, "utf8");
  // YAML is a superset of JSON, so one parser handles both file types.
  return validateConfig(parse(text));
}
