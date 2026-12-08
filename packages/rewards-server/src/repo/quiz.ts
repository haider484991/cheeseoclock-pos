// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { isQuizSubjectId, SpinResultSchema, type QuizSubjectId, type SpinResult } from '@cheeseoclock/rewards-shared';
import { z } from 'zod';

import { date, dateOrNull, int, json, text, type Db, type Row } from '../db';
import type { StoredQuestion } from '../quiz/engine';

/** One daily-quiz round (rw_quiz_rounds, migration 0005). */
export interface QuizRoundRow {
  id: string;
  customerId: string;
  /** The spin day it was started on ("YYYY-MM-DD"). */
  spinDay: string;
  subject: QuizSubjectId;
  questions: StoredQuestion[];
  /** The rules the round started with: a settings change later never changes a round under way. */
  passMark: number;
  secondsPerQuestion: number;
  correctCount: number;
  status: 'open' | 'finished';
  passed: boolean | null;
  spinEarned: boolean;
  createdAt: Date;
  finishedAt: Date | null;
}

const StoredQuestionSchema = z.object({
  id: z.string().min(1).max(80),
  order: z.array(z.int().min(0).max(3)).length(4),
  servedAt: z.string().nullable(),
  answeredAt: z.string().nullable(),
  chosen: z.int().min(0).max(3).nullable(),
  correct: z.boolean().nullable(),
  timedOut: z.boolean().nullable(),
});
const StoredQuestionsSchema = z.array(StoredQuestionSchema).min(1).max(20);

const ROUND_COLUMNS = `id, customer_id, to_char(spin_day, 'YYYY-MM-DD') AS spin_day, subject, questions, pass_mark,
  seconds_per_question, correct_count, status, passed, spin_earned, created_at, finished_at`;

function roundOf(row: Row): QuizRoundRow {
  const subject = text(row.subject);
  if (!isQuizSubjectId(subject)) throw new TypeError(`Unknown quiz subject ${subject}`);
  return {
    id: text(row.id),
    customerId: text(row.customer_id),
    spinDay: text(row.spin_day),
    subject,
    questions: StoredQuestionsSchema.parse(json(row.questions)),
    passMark: int(row.pass_mark),
    secondsPerQuestion: int(row.seconds_per_question),
    correctCount: int(row.correct_count),
    status: row.status === 'finished' ? 'finished' : 'open',
    passed: typeof row.passed === 'boolean' ? row.passed : null,
    spinEarned: row.spin_earned === true,
    createdAt: date(row.created_at),
    finishedAt: dateOrNull(row.finished_at),
  };
}

/** The customer's round by id (anyone else's is null), locked for the rest of the transaction when `lock`. */
export async function quizRoundById(db: Db, id: string, customerId: string, lock: boolean): Promise<QuizRoundRow | null> {
  const rows = await db.query(`SELECT ${ROUND_COLUMNS} FROM rw_quiz_rounds WHERE id = $1 AND customer_id = $2${lock ? ' FOR UPDATE' : ''}`, [
    id,
    customerId,
  ]);
  return rows[0] ? roundOf(rows[0]) : null;
}

/** The round a start request with this Idempotency-Key made (a retry answers with it). */
export async function quizRoundByKey(db: Db, customerId: string, key: string): Promise<QuizRoundRow | null> {
  const rows = await db.query(`SELECT ${ROUND_COLUMNS} FROM rw_quiz_rounds WHERE customer_id = $1 AND idempotency_key = $2`, [customerId, key]);
  return rows[0] ? roundOf(rows[0]) : null;
}

/** The customer's rounds of one spin day, oldest first. */
export async function quizRoundsOn(db: Db, customerId: string, spinDay: string): Promise<QuizRoundRow[]> {
  const rows = await db.query(
    `SELECT ${ROUND_COLUMNS} FROM rw_quiz_rounds WHERE customer_id = $1 AND spin_day = $2::date ORDER BY created_at, id`,
    [customerId, spinDay],
  );
  return rows.map(roundOf);
}

/**
 * Rounds of an earlier spin day that were never finished: finished now, failed, no spin (2.1). Reads already treat
 * them so; this writes it down before a new round starts.
 */
export async function closeStaleQuizRounds(db: Db, customerId: string, spinDay: string, now: Date): Promise<void> {
  await db.query(
    `UPDATE rw_quiz_rounds SET status = 'finished', passed = false, spin_earned = false, finished_at = $3
      WHERE customer_id = $1 AND status = 'open' AND spin_day < $2::date`,
    [customerId, spinDay, now],
  );
}

/**
 * When each question of a subject was last on the customer's screen, from rounds started since `since` (Q9 needs the
 * last 30 days).
 */
export async function quizQuestionsSeen(db: Db, customerId: string, subject: QuizSubjectId, since: Date): Promise<Map<string, Date>> {
  const rows = await db.query(
    `SELECT questions FROM rw_quiz_rounds WHERE customer_id = $1 AND subject = $2 AND created_at >= $3`,
    [customerId, subject, since],
  );
  const seen = new Map<string, Date>();
  for (const row of rows) {
    for (const q of StoredQuestionsSchema.parse(json(row.questions))) {
      if (q.servedAt === null) continue;
      const at = new Date(q.servedAt);
      const before = seen.get(q.id);
      if (before === undefined || before.getTime() < at.getTime()) seen.set(q.id, at);
    }
  }
  return seen;
}

export async function insertQuizRound(
  db: Db,
  r: Omit<QuizRoundRow, 'correctCount' | 'status' | 'passed' | 'spinEarned' | 'finishedAt'> & { branchId: string; idempotencyKey: string },
): Promise<QuizRoundRow> {
  const rows = await db.query(
    `INSERT INTO rw_quiz_rounds (id, customer_id, branch_id, spin_day, subject, questions, pass_mark, seconds_per_question,
                                 status, idempotency_key, created_at)
     VALUES ($1, $2, $3, $4::date, $5, $6::jsonb, $7, $8, 'open', $9, $10)
     RETURNING ${ROUND_COLUMNS}`,
    [r.id, r.customerId, r.branchId, r.spinDay, r.subject, JSON.stringify(r.questions), r.passMark, r.secondsPerQuestion, r.idempotencyKey, r.createdAt],
  );
  const row = rows[0];
  if (!row) throw new Error('The quiz round was not saved');
  return roundOf(row);
}

/** Writes a round's answers and, once finished, its result. */
export async function saveQuizRound(db: Db, r: QuizRoundRow): Promise<void> {
  await db.query(
    `UPDATE rw_quiz_rounds SET questions = $2::jsonb, correct_count = $3, status = $4, passed = $5, spin_earned = $6, finished_at = $7
      WHERE id = $1`,
    [r.id, JSON.stringify(r.questions), r.correctCount, r.status, r.passed, r.spinEarned, r.finishedAt],
  );
}

/** Extra spins the quiz earned on a spin day (passed rounds that earned one). */
export async function quizSpinsEarnedOn(db: Db, customerId: string, spinDay: string): Promise<number> {
  const rows = await db.query<{ n: unknown }>(
    `SELECT count(*)::int AS n FROM rw_quiz_rounds WHERE customer_id = $1 AND spin_day = $2::date AND spin_earned`,
    [customerId, spinDay],
  );
  return int(rows[0]?.n ?? 0);
}

/** The extra spins (spin_no 2, 3, …) spun on a spin day, oldest first, as they were answered. */
export async function extraSpinsOn(db: Db, customerId: string, spinDay: string): Promise<SpinResult[]> {
  const rows = await db.query(
    `SELECT result FROM rw_spins WHERE customer_id = $1 AND spin_day = $2::date AND spin_no > 1 ORDER BY spin_no`,
    [customerId, spinDay],
  );
  return rows.map((r) => SpinResultSchema.parse(json(r.result)));
}

/** The oldest round of the spin day that earned a spin no extra spin has used yet, or null. */
export async function unusedEarnedRound(db: Db, customerId: string, spinDay: string): Promise<string | null> {
  const rows = await db.query<{ id: unknown }>(
    `SELECT r.id FROM rw_quiz_rounds r
      WHERE r.customer_id = $1 AND r.spin_day = $2::date AND r.spin_earned
        AND NOT EXISTS (SELECT 1 FROM rw_spins s WHERE s.quiz_round_id = r.id)
      ORDER BY r.finished_at, r.id LIMIT 1`,
    [customerId, spinDay],
  );
  return rows[0] ? text(rows[0].id) : null;
}
