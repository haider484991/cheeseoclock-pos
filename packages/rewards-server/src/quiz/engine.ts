// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The daily quiz's rules (docs/QUIZ-SPEC.md 2.2, 2.3, Q8, Q9), as pure functions: which questions a round asks, the
 * order of each question's options, the clock, the score, the pass mark and the spin a pass earns. No database here:
 * the handlers (handlers/quiz.ts) store what these return. The bank is a parameter, so tests run on a small bank.
 */
import { DAY_MS, type QuizSubjectId } from '@cheeseoclock/rewards-shared';

import type { BankQuestion } from './bank-types';

/** Every subject's questions (from rw_quiz_questions in production, repo/quiz-bank.ts; a missing subject has none). */
export type QuizBank = Readonly<Partial<Record<QuizSubjectId, readonly BankQuestion[]>>>;

/** An answer that reaches the server this long after the deadline still counts (the network, not the customer). */
export const QUIZ_GRACE_MS = 3_000;
/** Q9: no question twice within this many days while the subject still has others. */
export const QUIZ_FRESH_DAYS = 30;

/**
 * One question of a round as rw_quiz_rounds.questions keeps it. `order[i]` is the bank option shown at position i:
 * 0 is the right answer, 1 to 3 the wrong ones in the bank's order. Never sent to the app as it is.
 */
export interface StoredQuestion {
  id: string;
  order: number[];
  /** When it was put on screen (ISO); null until it is the question on screen. */
  servedAt: string | null;
  answeredAt: string | null;
  /** The option tapped (0–3, in the served order), or null: none (the time ran out). */
  chosen: number | null;
  correct: boolean | null;
  timedOut: boolean | null;
}

/** The questions of a subject (none for a subject the bank does not have). */
export function subjectQuestions(bank: QuizBank, subject: QuizSubjectId): readonly BankQuestion[] {
  return bank[subject] ?? [];
}

/** A shuffled copy (Fisher-Yates). */
export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/**
 * Q9: `count` question ids for a round. Those the customer has not seen in the last 30 days come first, at random;
 * when there are too few, the least recently seen fill the rest (oldest first, ties at random). The picked questions
 * come out in a random order. `lastSeen` holds when each question was last put on the customer's screen.
 */
export function pickQuestions(args: {
  ids: readonly string[];
  lastSeen: ReadonlyMap<string, Date>;
  now: Date;
  count: number;
  rng: () => number;
}): string[] {
  const { ids, lastSeen, now, count, rng } = args;
  const cutoff = now.getTime() - QUIZ_FRESH_DAYS * DAY_MS;
  const unique = [...new Set(ids)];
  const fresh = unique.filter((id) => {
    const seen = lastSeen.get(id);
    return seen === undefined || seen.getTime() <= cutoff;
  });
  if (fresh.length >= count) return shuffled(fresh, rng).slice(0, count);
  const seenRecently = shuffled(
    unique.filter((id) => !fresh.includes(id)),
    rng,
  ).sort((a, b) => (lastSeen.get(a)?.getTime() ?? 0) - (lastSeen.get(b)?.getTime() ?? 0));
  return shuffled([...fresh, ...seenRecently.slice(0, count - fresh.length)], rng);
}

/** A question's four options in a random order: the indexes into [correct, ...wrong]. */
export function optionOrder(rng: () => number): number[] {
  return shuffled([0, 1, 2, 3], rng);
}

/** The bank's options of a question: the right one first, then the wrong ones. */
export function bankOptions(q: BankQuestion): readonly string[] {
  return [q.correct, ...q.wrong];
}

/** A question's options as this round shows them. */
export function servedOptions(q: BankQuestion, order: readonly number[]): string[] {
  const all = bankOptions(q);
  return order.map((i) => all[i] ?? '');
}

/** Where the right answer sits in this round's order (0–3). */
export function correctOption(order: readonly number[]): number {
  return order.indexOf(0);
}

/**
 * A new round's questions (2.2): picked (Q9) and each one's options shuffled, with the first question served now.
 * `rng` is crypto randomness in production (handlers/util.ts cryptoRandom), never anything the app can see or work
 * out (12-08 review: a shuffle seeded from the round id let a script compute every right answer from the id alone).
 * The order is stored per question (`order`), so nothing is ever rebuilt from a seed.
 */
export function newRoundQuestions(args: {
  rng: () => number;
  ids: readonly string[];
  lastSeen: ReadonlyMap<string, Date>;
  now: Date;
  count: number;
}): StoredQuestion[] {
  const { rng } = args;
  const picked = pickQuestions({ ids: args.ids, lastSeen: args.lastSeen, now: args.now, count: args.count, rng });
  return picked.map((id, i) => ({
    id,
    order: optionOrder(rng),
    servedAt: i === 0 ? args.now.toISOString() : null,
    answeredAt: null,
    chosen: null,
    correct: null,
    timedOut: null,
  }));
}

/** The answer is due by then: served + the seconds a question has. */
export function deadlineOf(servedAt: Date, secondsPerQuestion: number): Date {
  return new Date(servedAt.getTime() + secondsPerQuestion * 1_000);
}

/** Timed out (2.3): no choice (the phone's clock ran out), or received more than 3 s after the deadline. */
export function isTimedOut(args: { choice: number | null; receivedAt: Date; deadline: Date }): boolean {
  return args.choice === null || args.receivedAt.getTime() > args.deadline.getTime() + QUIZ_GRACE_MS;
}

/** The question on screen: the first one not yet answered, or null once all are. */
export function currentIndex(questions: readonly StoredQuestion[]): number | null {
  const i = questions.findIndex((q) => q.answeredAt === null);
  return i < 0 ? null : i;
}

/**
 * Records the answer to the question on screen, received at `now`. A timed-out answer is wrong (its tap, if any, is
 * kept). Throws if the question was never served (a bug, never the customer's doing).
 */
export function answerQuestion(q: StoredQuestion, args: { choice: number | null; now: Date; secondsPerQuestion: number }): StoredQuestion {
  if (q.servedAt === null) throw new Error(`Question ${q.id} was answered before it was served`);
  const timedOut = isTimedOut({ choice: args.choice, receivedAt: args.now, deadline: deadlineOf(new Date(q.servedAt), args.secondsPerQuestion) });
  const correct = !timedOut && args.choice !== null && q.order[args.choice] === 0;
  return { ...q, answeredAt: args.now.toISOString(), chosen: args.choice, correct, timedOut };
}

/** Puts a question on screen now. */
export function serveQuestion(q: StoredQuestion, now: Date): StoredQuestion {
  return { ...q, servedAt: now.toISOString() };
}

export function rightAnswers(questions: readonly StoredQuestion[]): number {
  return questions.filter((q) => q.correct === true).length;
}

/** Q2: a round passes with at least `passMark` right answers. */
export function hasPassed(correct: number, passMark: number): boolean {
  return correct >= passMark;
}

/**
 * Q1, 2.3: a pass earns one extra spin while today's earned spins are under the day's most; staff phones can play but
 * never earn one.
 */
export function earnsSpin(args: { passed: boolean; earnedToday: number; spinsPerDay: number; isStaff: boolean }): boolean {
  return args.passed && !args.isStaff && args.earnedToday < args.spinsPerDay;
}
