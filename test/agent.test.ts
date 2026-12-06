import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ScreeningAgent, buildScreeningTool } from "../src/agent.js";
import { loadJobConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import { applyKnockouts } from "../src/knockout.js";
import { ScriptedApi, testJob, text, toolCall } from "./helpers.js";

const opts = { model: "claude-sonnet-5-5", effort: "low" as const };
const PHONE = "whatsapp:+919900000001";
let dirs: string[] = [];
function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), "screening-"));
  dirs.push(dir);
  return join(dir, "test.db");
}
afterEach(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  dirs = [];
});

describe("job config", () => {
  it("loads the shipped example config", () => {
    const job = loadJobConfig("config/job.yaml");
    expect(job.questions.length).toBeGreaterThan(3);
    expect(job.knockouts.every((k) => job.questions.some((q) => q.id === k.field))).toBe(true);
  });

  it("builds a strict tool schema with one field per question", () => {
    const tool = buildScreeningTool(testJob);
    expect(tool.strict).toBe(true);
    const answers = (tool.input_schema.properties as any).answers;
    expect(answers.required).toEqual(["years_experience", "notice_period_days", "open_to_hybrid"]);
    expect(answers.properties.open_to_hybrid.anyOf).toEqual([{ type: "boolean" }, { type: "null" }]);
  });
});

describe("knockout rules", () => {
  it("passes when every rule holds", () => {
    const r = applyKnockouts(testJob.knockouts, { years_experience: 3, notice_period_days: 30, open_to_hybrid: true });
    expect(r).toEqual({ passed: true, failed: [] });
  });

  it("fails each broken rule and treats missing answers as failures", () => {
    const r = applyKnockouts(testJob.knockouts, { years_experience: 0.5, notice_period_days: 90, open_to_hybrid: null });
    expect(r.passed).toBe(false);
    expect(r.failed).toEqual(["Needs 1+ years", "Notice period too long", "Must be okay with hybrid"]);
  });

  it("supports the `in` operator case-insensitively", () => {
    const rules = [{ field: "city", op: "in" as const, value: ["Bengaluru", "Mysuru"], reason: "Must be local" }];
    expect(applyKnockouts(rules, { city: "bengaluru" }).passed).toBe(true);
    expect(applyKnockouts(rules, { city: "Delhi" }).passed).toBe(false);
  });
});

describe("conversation state", () => {
  it("persists history per phone number across Store instances", async () => {
    const path = tempDbPath();
    const api = new ScriptedApi([text("Hi! How many years of experience do you have?"), text("Thanks. Notice period?")]);

    const store1 = new Store(path);
    const reply1 = await new ScreeningAgent(api, store1, testJob, opts).handleMessage(PHONE, "Hi");
    expect(reply1).toContain("years of experience");
    store1.close();

    // A fresh Store on the same file (like a server restart) sees the history.
    const store2 = new Store(path);
    await new ScreeningAgent(api, store2, testJob, opts).handleMessage(PHONE, "3 years");
    const second = api.calls[1].messages;
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(second[2].content).toBe("3 years");
    expect(store2.getConversation(PHONE).messages).toHaveLength(4);
    // Another phone number starts from an empty history.
    expect(store2.getConversation("whatsapp:+10000000000").messages).toEqual([]);
    store2.close();
  });

  it("sends the configured model, effort and the screening tool", async () => {
    const api = new ScriptedApi([text("Hello")]);
    await new ScreeningAgent(api, new Store(":memory:"), testJob, { model: "my-model", effort: "medium" }).handleMessage(PHONE, "Hi");
    expect(api.calls[0].model).toBe("my-model");
    expect(api.calls[0].output_config?.effort).toBe("medium");
    expect(api.calls[0].tools?.[0]).toMatchObject({ name: "record_screening_result" });
    expect(api.calls[0].tool_choice).toEqual({ type: "auto" });
  });

  it("does not save the turn when the API call fails, so a resend works", async () => {
    const store = new Store(":memory:");
    const agent = new ScreeningAgent(new ScriptedApi([]), store, testJob, opts);
    await expect(agent.handleMessage(PHONE, "Hi")).rejects.toThrow();
    expect(store.getConversation(PHONE).messages).toEqual([]);
  });
});

describe("record_screening_result tool", () => {
  it("saves the structured result, sends a tool_result and returns the closing text", async () => {
    const store = new Store(":memory:");
    const input = {
      answers: { years_experience: 3, notice_period_days: 30, open_to_hybrid: true },
      score: 82,
      passed: true,
      reason: "Solid backend experience, short notice.",
    };
    const api = new ScriptedApi([toolCall(input), text("Thanks! The team will get back to you.")]);
    const agent = new ScreeningAgent(api, store, testJob, opts);

    const reply = await agent.handleMessage(PHONE, "Yes, hybrid is fine");
    expect(reply).toBe("Thanks! The team will get back to you.");

    const [row] = store.listResults();
    expect(row).toMatchObject({ phone: PHONE, score: 82, passed: true, model_passed: true, knockout_failures: [] });
    expect(row.answers).toEqual(input.answers);

    // The second request carried the tool_result for the tool call.
    const last = api.calls[1].messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_1" })]);

    // The conversation is closed; further messages get a canned reply without calling Claude.
    expect(store.getConversation(PHONE).status).toBe("completed");
    expect(await agent.handleMessage(PHONE, "hello?")).toContain("complete");
    expect(api.calls).toHaveLength(2);
  });

  it("knockout rules override a pass from the model", async () => {
    const store = new Store(":memory:");
    const input = {
      answers: { years_experience: 5, notice_period_days: 90, open_to_hybrid: true },
      score: 90,
      passed: true,
      reason: "Strong profile.",
    };
    const api = new ScriptedApi([toolCall(input), text("Thanks!")]);
    await new ScreeningAgent(api, store, testJob, opts).handleMessage(PHONE, "90 days");
    const [row] = store.listResults();
    expect(row.passed).toBe(false);
    expect(row.model_passed).toBe(true);
    expect(row.knockout_failures).toEqual(["Notice period too long"]);
    expect(row.reason).toMatch(/^Knockout: Notice period too long/);
  });

  it("returns an error tool_result for malformed input and saves nothing", async () => {
    const store = new Store(":memory:");
    const bad = { answers: { years_experience: "three" }, score: 50, passed: false, reason: "x" };
    const api = new ScriptedApi([toolCall(bad), text("Sorry, how many years exactly?")]);
    const reply = await new ScreeningAgent(api, store, testJob, opts).handleMessage(PHONE, "three-ish");
    expect(reply).toBe("Sorry, how many years exactly?");
    expect(store.listResults()).toEqual([]);
    expect(store.getConversation(PHONE).status).toBe("active");
    const result = (api.calls[1].messages.at(-1)!.content as any[])[0];
    expect(result).toMatchObject({ type: "tool_result", is_error: true });
  });

  it("RESTART clears the saved result and history", async () => {
    const store = new Store(":memory:");
    const input = { answers: { years_experience: 2, notice_period_days: 0, open_to_hybrid: true }, score: 70, passed: true, reason: "ok" };
    const api = new ScriptedApi([toolCall(input), text("Thanks!"), text("Hi again! Years of experience?")]);
    const agent = new ScreeningAgent(api, store, testJob, opts);
    await agent.handleMessage(PHONE, "yes");
    expect(store.listResults()).toHaveLength(1);
    expect(await agent.handleMessage(PHONE, "restart")).toContain("Years of experience");
    expect(store.listResults()).toHaveLength(0);
    expect(store.getConversation(PHONE).messages).toHaveLength(2);
  });
});
