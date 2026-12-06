import { describe, expect, it } from "vitest";
import { ScreeningAgent } from "../src/agent.js";
import { Store } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { computeTwilioSignature, twimlMessage } from "../src/twilio.js";
import { ScriptedApi, testJob, text, toolCall } from "./helpers.js";

const opts = { model: "claude-sonnet-5-5", effort: "low" as const };
const TOKEN = "test-auth-token";
const BASE = "https://example.ngrok-free.app";
const form = (p: Record<string, string>) => new URLSearchParams(p).toString();
const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

function setup(responses: ReturnType<typeof text>[], extra: { twilioAuthToken?: string; adminApiKey?: string } = {}) {
  const store = new Store(":memory:");
  const agent = new ScreeningAgent(new ScriptedApi(responses), store, testJob, opts);
  const app = buildServer({ agent, store, job: testJob, publicBaseUrl: BASE, ...extra });
  return { app, store };
}

describe("twilio helpers", () => {
  it("matches Twilio's documented signature example", () => {
    // Example from Twilio security docs; value cross-checked with the official twilio npm library.
    const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
    expect(computeTwilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", params)).toBe(
      "0/KCTR6DLpKmkAf8muzZqo1nDgQ=",
    );
  });

  it("escapes XML in replies", () => {
    expect(twimlMessage(`5 < 6 & "ok"`)).toContain("<Message>5 &lt; 6 &amp; &quot;ok&quot;</Message>");
  });
});

describe("POST /webhook/whatsapp", () => {
  it("returns valid TwiML with the agent's reply", async () => {
    const { app } = setup([text("Hi, I'm Asha! How many years of experience do you have?")]);
    const res = await app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      headers: FORM_HEADERS,
      payload: form({ From: "whatsapp:+919900000001", Body: "Hi" }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/xml/);
    expect(res.body).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Message>Hi, I&apos;m Asha! How many years of experience do you have?</Message></Response>`,
    );
  });

  it("rejects a bad signature and accepts a good one when TWILIO_AUTH_TOKEN is set", async () => {
    const { app } = setup([text("Hello")], { twilioAuthToken: TOKEN });
    const params = { From: "whatsapp:+919900000001", Body: "Hi" };
    const bad = await app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      headers: { ...FORM_HEADERS, "x-twilio-signature": "forged" },
      payload: form(params),
    });
    expect(bad.statusCode).toBe(403);

    const sig = computeTwilioSignature(TOKEN, `${BASE}/webhook/whatsapp`, params);
    const good = await app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      headers: { ...FORM_HEADERS, "x-twilio-signature": sig },
      payload: form(params),
    });
    expect(good.statusCode).toBe(200);
    expect(good.body).toContain("<Message>Hello</Message>");
  });

  it("replies with an apology (still 200 TwiML) when Claude fails", async () => {
    const { app } = setup([]);
    const res = await app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      headers: FORM_HEADERS,
      payload: form({ From: "whatsapp:+1", Body: "Hi" }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<Response><Message>Sorry");
  });
});

describe("admin endpoints", () => {
  const input = { answers: { years_experience: 2, notice_period_days: 15, open_to_hybrid: true }, score: 75, passed: true, reason: 'Good, "keen"' };

  it("are disabled without ADMIN_API_KEY and need the right key", async () => {
    expect((await setup([]).app.inject({ url: "/candidates" })).statusCode).toBe(503);
    const { app } = setup([], { adminApiKey: "secret" });
    expect((await app.inject({ url: "/candidates" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/candidates", headers: { "x-api-key": "nope" } })).statusCode).toBe(401);
  });

  it("list candidates as JSON and CSV", async () => {
    const { app } = setup([toolCall(input), text("Thanks!")], { adminApiKey: "secret" });
    await app.inject({ method: "POST", url: "/webhook/whatsapp", headers: FORM_HEADERS, payload: form({ From: "whatsapp:+91", Body: "yes" }) });

    const json = await app.inject({ url: "/candidates", headers: { "x-api-key": "secret" } });
    expect(json.statusCode).toBe(200);
    expect(json.json().candidates[0]).toMatchObject({ phone: "whatsapp:+91", score: 75, passed: true });

    const csv = await app.inject({ url: "/candidates.csv", headers: { "x-api-key": "secret" } });
    expect(csv.headers["content-type"]).toMatch(/^text\/csv/);
    const [header, row] = csv.body.trim().split("\n");
    expect(header).toBe("phone,created_at,score,passed,model_passed,reason,knockout_failures,years_experience,notice_period_days,open_to_hybrid");
    expect(row).toContain(`75,true,true,"Good, ""keen""",,2,15,true`);
  });
});
