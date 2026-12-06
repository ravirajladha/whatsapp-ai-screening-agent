// Terminal chat with the screening agent, no Twilio needed.
// Usage: npm run simulate            (talks to Claude; needs credentials)
//        npm run simulate -- --phone +15550001111
// Results land in the same SQLite file the server uses, so GET /candidates
// shows simulated candidates too.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { ScreeningAgent } from "../src/agent.js";
import { loadJobConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import { agentOptionsFromEnv, messagesApiFromEnv } from "../src/env.js";

const phoneArg = process.argv.indexOf("--phone");
const phone = `sim:${phoneArg > -1 ? process.argv[phoneArg + 1] : "+10000000000"}`;

const job = loadJobConfig(process.env.JOB_CONFIG ?? "config/job.yaml");
const store = new Store(process.env.DATABASE_PATH ?? "data/screening.db");
const opts = agentOptionsFromEnv();
const agent = new ScreeningAgent(messagesApiFromEnv(), store, job, opts);

console.log(`Simulating WhatsApp chat as ${phone} for "${job.role}" (model ${opts.model}).`);
console.log("Type your replies. RESTART starts over, /result shows the saved result, /quit exits.\n");

/** Sends one candidate message through the same code path the webhook uses. */
async function send(line: string): Promise<void> {
  try {
    const reply = await agent.handleMessage(phone, line);
    console.log(`\n${job.agent_name} > ${reply}\n`);
  } catch (err) {
    // Most often missing credentials: run `ant auth login` or set ANTHROPIC_API_KEY.
    console.error(`\n[error] ${(err as Error).message}\n`);
  }
}

console.log("you > Hi");
await send("Hi");

const rl = createInterface({ input: stdin, output: stdout, prompt: "you > " });
rl.prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (line === "/quit") break;
  if (line === "/result") {
    console.log(JSON.stringify(store.listResults().find((r) => r.phone === phone) ?? "no result yet", null, 2));
  } else if (line) {
    await send(line);
  }
  rl.prompt();
}
rl.close();
store.close();
