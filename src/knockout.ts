// Deterministic knockout rules. The model scores the candidate, but hard
// requirements (notice period, salary band, ...) are enforced here in code so
// a persuasive answer cannot talk its way past them.
import type { KnockoutRule } from "./config.js";

export type Answers = Record<string, number | string | boolean | null>;

export interface KnockoutOutcome {
  passed: boolean;
  failed: string[]; // human-readable reasons for every rule that failed
}

function ruleHolds(rule: KnockoutRule, actual: Answers[string]): boolean {
  // A missing answer cannot satisfy a hard requirement.
  if (actual === null || actual === undefined) return false;
  switch (rule.op) {
    case "gte":
      return typeof actual === "number" && actual >= Number(rule.value);
    case "lte":
      return typeof actual === "number" && actual <= Number(rule.value);
    case "eq":
      return actual === rule.value;
    case "in":
      return Array.isArray(rule.value) && rule.value.some((v) =>
        typeof v === "string" && typeof actual === "string"
          ? v.toLowerCase() === actual.toLowerCase()
          : v === actual,
      );
  }
}

export function applyKnockouts(rules: KnockoutRule[], answers: Answers): KnockoutOutcome {
  const failed = rules.filter((r) => !ruleHolds(r, answers[r.field])).map((r) => r.reason);
  return { passed: failed.length === 0, failed };
}
