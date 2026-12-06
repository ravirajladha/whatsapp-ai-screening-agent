// Entry point: wires config, SQLite, the Claude client and the HTTP server.
import { ScreeningAgent } from "./agent.js";
import { loadJobConfig } from "./config.js";
import { Store } from "./db.js";
import { agentOptionsFromEnv, messagesApiFromEnv } from "./env.js";
import { buildServer } from "./server.js";

const job = loadJobConfig(process.env.JOB_CONFIG ?? "config/job.yaml");
const store = new Store(process.env.DATABASE_PATH ?? "data/screening.db");
const agent = new ScreeningAgent(messagesApiFromEnv(), store, job, agentOptionsFromEnv());

if (!process.env.TWILIO_AUTH_TOKEN) {
  console.warn("TWILIO_AUTH_TOKEN is not set: webhook signatures are NOT checked (fine for local testing only).");
}

const app = buildServer({
  agent,
  store,
  job,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  publicBaseUrl: process.env.PUBLIC_BASE_URL,
  adminApiKey: process.env.ADMIN_API_KEY,
  logger: true,
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
