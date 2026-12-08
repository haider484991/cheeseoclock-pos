// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * One question of the daily quiz's bank (docs/QUIZ-SPEC.md section 4). Server only: the app never holds a question
 * with its answer. The questions themselves live in this (private) repo under quiz/bank/ and, in production, in the
 * database (rw_quiz_questions, filled by scripts/quiz-bank-sql.mjs): never in the website's repo, which is public. Options are shuffled per round by the server, so a file never needs to vary where the answer sits.
 */
export interface BankQuestion {
  /** `<subject id>.<3 digits>`, e.g. 'matric.physics.007'. Never reused or renumbered once live (rounds keep ids). */
  id: string;
  /** The question: plain English, at most 220 characters. */
  q: string;
  /** The one right answer, at most 80 characters. */
  correct: string;
  /** Three answers that are clearly wrong to someone who knows, each at most 80 characters. */
  wrong: readonly [string, string, string];
  /** Why the right answer is right, shown after the tap: at most 160 characters. */
  explain: string;
  /** 1 easy, 2 medium, 3 hard (for that level). */
  level: 1 | 2 | 3;
}
