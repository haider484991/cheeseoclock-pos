// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { isQuizSubjectId, type QuizSubjectId } from '@cheeseoclock/rewards-shared';

import { int, json, text, type Db } from '../db';
import type { BankQuestion } from '../quiz/bank-types';
import type { QuizBank } from '../quiz/engine';

/**
 * The daily quiz's questions, read from rw_quiz_questions (migration 0005). They live in the database, never in the
 * website's code: the website's repository is public. The rewards app's repository (private) holds them and fills the
 * table (scripts/quiz-bank-sql.mjs). A row that does not read as a question is left out, never served half-formed.
 */
export async function loadQuizBank(db: Db): Promise<QuizBank> {
  const rows = await db.query<Record<string, unknown>>(
    'SELECT id, subject, prompt, correct, wrong, explanation, level FROM rw_quiz_questions ORDER BY subject, id',
  );
  const bank: Partial<Record<QuizSubjectId, BankQuestion[]>> = {};
  for (const row of rows) {
    const subject = text(row.subject);
    const wrong = json(row.wrong);
    const level = int(row.level);
    if (!isQuizSubjectId(subject) || !Array.isArray(wrong) || wrong.length !== 3 || !wrong.every((w) => typeof w === 'string')) continue;
    if (level !== 1 && level !== 2 && level !== 3) continue;
    (bank[subject] ??= []).push({
      id: text(row.id),
      q: text(row.prompt),
      correct: text(row.correct),
      wrong: [wrong[0], wrong[1], wrong[2]] as [string, string, string],
      explain: text(row.explanation),
      level,
    });
  }
  return bank;
}

/** How long one Worker keeps the questions it read: a bank update shows everywhere within this. */
export const QUIZ_BANK_CACHE_MS = 10 * 60_000;

let cached: { at: number; bank: QuizBank } | null = null;

/**
 * The bank for a request: read once per Worker and kept for QUIZ_BANK_CACHE_MS (about 1,000 rows; the quiz is a few
 * calls per customer a day). Only a finished read is kept, never a pending one: on Cloudflare a read belongs to the
 * request that started it, and a customer who drops that request cancels it, so a second request waiting on it would
 * hang (and every request after it, the pending read never ending). Two requests at once each read; that is cheap.
 * A failed read is not kept, and neither is an empty table (the questions not loaded yet), so the next request reads.
 */
export async function quizBankFromDb(db: Db, now: Date): Promise<QuizBank> {
  if (cached !== null && now.getTime() - cached.at < QUIZ_BANK_CACHE_MS && now.getTime() >= cached.at) return cached.bank;
  const bank = await loadQuizBank(db);
  if (Object.keys(bank).length > 0) cached = { at: now.getTime(), bank };
  return bank;
}

/** Tests: forget the kept bank (each test has its own database). */
export function forgetQuizBank(): void {
  cached = null;
}
