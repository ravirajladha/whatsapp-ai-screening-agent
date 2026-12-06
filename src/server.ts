// HTTP layer: Twilio webhook, admin JSON/CSV endpoints, health check.
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import formbody from "@fastify/formbody";
import type { ScreeningAgent } from "./agent.js";
import type { JobConfig } from "./config.js";
import type { CandidateResult, Store } from "./db.js";
import { isValidTwilioSignature, twimlMessage } from "./twilio.js";

export interface ServerOptions {
  agent: ScreeningAgent;
  store: Store;
  job: JobConfig;
  twilioAuthToken?: string; // when set, unsigned/forged webhooks get 403
  publicBaseUrl?: string; // e.g. https://abc.ngrok-free.app (what Twilio signed)
  adminApiKey?: string; // when unset, admin endpoints are disabled
  logger?: boolean;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Rebuilds the URL Twilio called, which is what the signature covers. */
function publicUrl(req: FastifyRequest, base?: string): string {
  if (base) return base.replace(/\/$/, "") + req.url;
  const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol;
  const host = (req.headers["x-forwarded-host"] as string) ?? req.headers.host;
  return `${proto}://${host}${req.url}`;
}

/** Quotes a CSV cell and neutralises spreadsheet formulas in free-text values. */
function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: CandidateResult[], job: JobConfig): string {
  const qIds = job.questions.map((q) => q.id);
  const header = ["phone", "created_at", "score", "passed", "model_passed", "reason", "knockout_failures", ...qIds];
  const lines = rows.map((r) =>
    [
      r.phone,
      r.created_at,
      r.score,
      r.passed,
      r.model_passed,
      r.reason,
      r.knockout_failures.join("; "),
      ...qIds.map((id) => r.answers[id]),
    ]
      .map(csvCell)
      .join(","),
  );
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false });
  app.register(formbody); // Twilio posts application/x-www-form-urlencoded

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/webhook/whatsapp", async (req, reply) => {
    const params = (req.body ?? {}) as Record<string, string>;
    if (opts.twilioAuthToken) {
      const sig = req.headers["x-twilio-signature"] as string | undefined;
      if (!isValidTwilioSignature(opts.twilioAuthToken, sig, publicUrl(req, opts.publicBaseUrl), params)) {
        req.log.warn("rejected webhook with invalid Twilio signature");
        return reply.code(403).send("invalid signature");
      }
    }
    const from = params.From; // e.g. "whatsapp:+919876543210"
    if (!from) return reply.code(400).send("missing From");

    let text: string;
    try {
      text = await opts.agent.handleMessage(from, params.Body ?? "");
    } catch (err) {
      // Reply with 200 + an apology so Twilio does not retry; the turn was not
      // saved, so the candidate can simply resend.
      req.log.error(err, "agent failed");
      text = "Sorry, I hit a problem on my side. Please send that again in a minute.";
    }
    return reply.type("text/xml").send(twimlMessage(text));
  });

  // Admin endpoints: require the x-api-key header to match ADMIN_API_KEY.
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/candidates")) return;
    if (!opts.adminApiKey) return reply.code(503).send({ error: "admin API disabled: set ADMIN_API_KEY" });
    const key = req.headers["x-api-key"];
    if (typeof key !== "string" || !safeEqual(key, opts.adminApiKey)) {
      return reply.code(401).send({ error: "missing or wrong x-api-key" });
    }
  });

  app.get("/candidates", async () => ({ role: opts.job.role, candidates: opts.store.listResults() }));

  app.get("/candidates.csv", async (_req, reply) =>
    reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="candidates.csv"')
      .send(toCsv(opts.store.listResults(), opts.job)),
  );

  return app;
}
