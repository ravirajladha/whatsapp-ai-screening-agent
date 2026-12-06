// SQLite persistence using Node's built-in node:sqlite (no native build step).
// Two tables: per-phone conversation state, and the final screening results.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import type { Answers } from "./knockout.js";

export type ConversationStatus = "active" | "completed";

export interface Conversation {
  phone: string;
  status: ConversationStatus;
  // Full Claude message history, stored exactly as the API returned it
  // (thinking blocks included) so it can be replayed unchanged next turn.
  messages: Anthropic.Beta.BetaMessageParam[];
}

export interface CandidateResult {
  phone: string;
  answers: Answers;
  score: number;
  passed: boolean;
  reason: string;
  model_passed: boolean; // what the model decided before knockout rules
  knockout_failures: string[];
  created_at: string;
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS conversations (
        phone TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        messages_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS candidates (
        phone TEXT PRIMARY KEY,
        answers_json TEXT NOT NULL,
        score INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        reason TEXT NOT NULL,
        model_passed INTEGER NOT NULL,
        knockout_failures_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  getConversation(phone: string): Conversation {
    const row = this.db
      .prepare("SELECT phone, status, messages_json FROM conversations WHERE phone = ?")
      .get(phone) as { phone: string; status: ConversationStatus; messages_json: string } | undefined;
    if (!row) return { phone, status: "active", messages: [] };
    return { phone: row.phone, status: row.status, messages: JSON.parse(row.messages_json) };
  }

  saveConversation(c: Conversation): void {
    this.db
      .prepare(
        `INSERT INTO conversations (phone, status, messages_json) VALUES (?, ?, ?)
         ON CONFLICT(phone) DO UPDATE SET status = excluded.status,
           messages_json = excluded.messages_json, updated_at = datetime('now')`,
      )
      .run(c.phone, c.status, JSON.stringify(c.messages));
  }

  /** Clears a phone's conversation and result so the candidate can start over. */
  reset(phone: string): void {
    this.db.prepare("DELETE FROM conversations WHERE phone = ?").run(phone);
    this.db.prepare("DELETE FROM candidates WHERE phone = ?").run(phone);
  }

  saveResult(r: Omit<CandidateResult, "created_at">): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO candidates
         (phone, answers_json, score, passed, reason, model_passed, knockout_failures_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.phone,
        JSON.stringify(r.answers),
        Math.round(r.score),
        r.passed ? 1 : 0,
        r.reason,
        r.model_passed ? 1 : 0,
        JSON.stringify(r.knockout_failures),
      );
  }

  listResults(): CandidateResult[] {
    const rows = this.db.prepare("SELECT * FROM candidates ORDER BY created_at DESC").all() as Array<
      Record<string, string | number>
    >;
    return rows.map((row) => ({
      phone: String(row.phone),
      answers: JSON.parse(String(row.answers_json)),
      score: Number(row.score),
      passed: row.passed === 1,
      reason: String(row.reason),
      model_passed: row.model_passed === 1,
      knockout_failures: JSON.parse(String(row.knockout_failures_json)),
      created_at: String(row.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
