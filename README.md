# WhatsApp AI Screening Agent

A small, working WhatsApp bot that screens job candidates with Claude. A candidate messages your WhatsApp number, the agent asks the screening questions one at a time, understands free-text answers ("about 2.5 yrs", "1 month notice", "15L"), and saves a structured result with a score, a pass/fail decision and a reason. Recruiters pull the results as JSON or CSV.

This is a demo and portfolio project by **Ravi Raj Ladha**. It is not a product, and no client uses it. It shows how I build this kind of agent, with code that is small enough to read in one sitting.

- GitHub: https://github.com/ravirajladha
- Website: https://attentionisallyouneed.in/

## What it does

- **Twilio WhatsApp webhook** (`POST /webhook/whatsapp`). It replies with TwiML. When `TWILIO_AUTH_TOKEN` is set, it checks the `X-Twilio-Signature` header on every request and rejects forged ones with 403.
- **Per-phone conversation state in SQLite**, using Node's built-in `node:sqlite`. A server restart does not lose a chat in progress.
- **Claude-driven screening** from a YAML job config (`config/job.yaml`): the role, the questions with their answer types, and the knockout rules (notice period, years of experience, salary band, location / hybrid).
- **Structured result through tool use.** When Claude has every answer, it calls the `record_screening_result` tool. The tool schema is generated from the config, with one typed field per question, and uses `strict: true`.
- **Knockout rules enforced in code.** The model gives a score and a pass/fail. The knockout rules then run in code, so a failed hard requirement always means a fail, however good the rest of the answers sound. Both decisions are stored (`model_passed` and `passed`).
- **Admin API**: `GET /candidates` (JSON) and `GET /candidates.csv`, protected by an `x-api-key` header.
- **Terminal simulator**, so you can try the agent without a Twilio account.
- **Tests** with the Claude client replaced by a scripted fake, so they need no network and no API key.

## Flow

```mermaid
sequenceDiagram
    participant C as Candidate (WhatsApp)
    participant T as Twilio
    participant S as Fastify server
    participant DB as SQLite
    participant AI as Claude (Messages API)

    C->>T: "Hi"
    T->>S: POST /webhook/whatsapp (signed form post)
    S->>S: verify X-Twilio-Signature
    S->>DB: load history for this phone number
    S->>AI: system prompt from job.yaml + history + tool
    AI-->>S: next question (text)
    S->>DB: save history
    S-->>T: TwiML <Message>
    T-->>C: "How many years of experience do you have?"
    Note over C,AI: ...one question per message...
    AI-->>S: tool_use record_screening_result {answers, score, passed, reason}
    S->>S: validate input, apply knockout rules
    S->>DB: save candidate result
    S->>AI: tool_result
    AI-->>S: closing message
    S-->>C: "Thanks! The hiring team will get back to you."
```

Recruiter side: `GET /candidates` or `GET /candidates.csv` with the `x-api-key` header.

## Project layout

```
config/job.yaml      role, questions, knockout rules, pass score
src/agent.ts         system prompt, tool schema, the tool-use loop
src/knockout.ts      deterministic knockout rules
src/db.ts            SQLite store (conversations, candidates)
src/twilio.ts        signature check and TwiML
src/server.ts        webhook, admin JSON/CSV endpoints
src/index.ts         entry point
scripts/simulate.ts  terminal chat, no Twilio needed
test/                Vitest tests with a mocked Claude client
```

## Quickstart

Requirements: Node.js 22.13 or later (for `node:sqlite`), a Claude API account, and for the WhatsApp part, a Twilio account and ngrok.

```bash
npm install
cp .env.example .env     # then edit .env
npm test                 # runs offline, no API key needed
```

Claude credentials: run `ant auth login` once (browser sign-in, no key to copy), or set `ANTHROPIC_API_KEY` in `.env`. The default model is `claude-sonnet-5-5`. Change it with `ANTHROPIC_MODEL`, and change the reasoning effort with `ANTHROPIC_EFFORT` (default `low`, which suits short chat turns).

### Try it in the terminal (no Twilio)

```bash
npm run simulate
npm run simulate -- --phone +15550001111   # pretend to be another candidate
```

Type answers as a candidate would. `/result` prints the saved result, `RESTART` starts over, `/quit` exits. The simulator writes to the same SQLite file as the server, so its candidates also appear in `GET /candidates`.

### Run the server

```bash
npm run dev            # development, reloads on change
# or
npm run build && npm start
```

### Connect WhatsApp with the Twilio sandbox and ngrok

1. Start the server: `npm run dev` (port 3000).
2. In another terminal, expose it: `ngrok http 3000`. Copy the `https://...ngrok-free.app` URL.
3. In `.env`, set `PUBLIC_BASE_URL` to that URL, and set `TWILIO_AUTH_TOKEN` to the Auth Token from the Twilio Console home page. Restart the server. The signature check uses `PUBLIC_BASE_URL`, because the URL Twilio signs is the public one, not `localhost`.
4. In the Twilio Console, open **Messaging > Try it out > Send a WhatsApp message**. Join the sandbox: from your phone, send the `join <your-code>` message it shows to the sandbox number.
5. On the sandbox settings tab, set **When a message comes in** to `https://<your-ngrok-url>/webhook/whatsapp`, method `POST`. Save.
6. Send "Hi" to the sandbox number from WhatsApp. The agent greets you and starts the screening.
7. Read the results:

```bash
curl -H "x-api-key: $ADMIN_API_KEY" http://localhost:3000/candidates
curl -H "x-api-key: $ADMIN_API_KEY" -o candidates.csv http://localhost:3000/candidates.csv
```

### Docker

```bash
docker build -t whatsapp-screening .
docker run --rm -p 3000:3000 --env-file .env -v screening-data:/app/data whatsapp-screening
```

In a container there is no `ant auth login` profile, so set `ANTHROPIC_API_KEY` in `.env`.

## Configuring a role

Edit `config/job.yaml`, or point `JOB_CONFIG` at another file. JSON works too.

```yaml
questions:
  - id: notice_period_days     # becomes a field in the result and a CSV column
    type: number               # number | string | boolean
    ask: What is your notice period, in days?
knockouts:
  - field: notice_period_days
    op: lte                    # gte | lte | eq | in
    value: 60
    reason: Notice period must be 60 days or less
pass_score: 60
```

The config is checked at startup. A knockout on a field that is not a question id, a duplicate id or an unknown type stops the server with a clear error.

## Design notes

- **One code path.** The webhook and the simulator both call `ScreeningAgent.handleMessage(phone, text)`.
- **History is stored exactly as Claude returned it**, including thinking blocks, and replayed unchanged on the next message, as the API expects.
- **A failed Claude call saves nothing.** The webhook still answers 200 with an apology, so Twilio does not retry, and the candidate can resend.
- **The tool input is validated** before it is saved. A malformed call goes back to Claude as an error `tool_result`, and Claude asks the candidate again.
- **Refusals** (`stop_reason: "refusal"`) get a polite reply. The request opts in to server-side refusal fallback (`fallbacks: "default"`).
- **CSV export** quotes values and neutralises cells that start with `=`, `+`, `-` or `@`, because candidate free text ends up in a spreadsheet.

## How I'd adapt this for a client

- **Reply asynchronously.** Twilio waits about 15 seconds for a webhook response. For long turns, answer the webhook with an empty `<Response/>` at once, then send the reply with the Twilio Messages API from a job queue (BullMQ, SQS).
- **WhatsApp Cloud API instead of Twilio**, if the client wants Meta's API directly. Only `src/twilio.ts` and the webhook route change.
- **Postgres instead of SQLite** for several server instances. The `Store` class is the only file that touches the database.
- **Approved message templates.** WhatsApp only allows free-form messages within 24 hours of the candidate's last message. To start conversations (for example, after a job application), send an approved template first.
- **Lead qualification instead of hiring.** The same pattern works for sales: swap the questions for budget, timeline and decision maker, and the knockouts for a minimum budget or a service area.
- **CRM / ATS hand-off.** After `record_screening_result`, push the row to the client's ATS or CRM (Greenhouse, Lever, HubSpot, Zoho), or post passed candidates to Slack.
- **Languages.** Claude answers in the candidate's language if the prompt allows it. Add a line to the system prompt and test with real messages.
- **Evaluation before launch.** Collect 30 to 50 realistic (anonymised) chats and check that the agent's extracted answers match a human's, before changing prompts or models.
- **Data protection.** Add a consent line in the first message, a retention period, and deletion on request.

## License

MIT, see [LICENSE](LICENSE).
