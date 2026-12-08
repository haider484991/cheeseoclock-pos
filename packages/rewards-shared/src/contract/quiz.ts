// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';
import { STUDY_LEVELS, ALL_STUDY_GROUPS, groupBelongsTo, isQuizSubjectId } from '../quiz';
import { CountSchema, DayKeySchema, IdSchema, IsoDateTimeSchema } from './common';

/**
 * The daily quiz (docs/QUIZ-SPEC.md). A round is served one question at a time: the server keeps the answers and the
 * clock, so the app never holds a question's answer before the customer has answered it. A question's clock starts
 * when it is served: the first one with the round (POST quiz/rounds), each next one when the customer asks for it
 * (POST quiz/rounds/:id/next), so reading an answer's explanation never uses the next question's time.
 *
 * Every quiz response carries the server's clock (`now`): the app counts a question's time down on it (its own clock
 * plus the difference), never on the phone's clock alone.
 */

export const StudyLevelSchema = z.enum(STUDY_LEVELS);
export const StudyGroupSchema = z.enum(ALL_STUDY_GROUPS as [string, ...string[]]);

/** "What do you study?": a level and one of its groups. */
export const StudySchema = z
  .strictObject({ level: StudyLevelSchema, group: StudyGroupSchema })
  .refine((s) => groupBelongsTo(s.level, s.group), { message: 'That group is not in that level', path: ['group'] });
export type Study = z.infer<typeof StudySchema>;

export const QuizSubjectIdSchema = z.string().min(3).max(40).refine(isQuizSubjectId, { message: 'No such subject' });

/** A subject the customer can pick. `name` is English; the app shows its own words for known ids. */
export const QuizSubjectSchema = z.object({ id: z.string().min(1).max(40), name: z.string().min(1).max(60) });
export type QuizSubject = z.infer<typeof QuizSubjectSchema>;

/** The question on screen. Its options are in this round's order (shuffled by the server). */
export const QuizQuestionSchema = z.object({
  /** 0-based position in the round. */
  index: z.int().min(0).max(19),
  prompt: z.string().min(1).max(400),
  options: z.array(z.string().min(1).max(200)).length(4),
  /** Served at; an answer the server receives after `deadline` counts as timed out (wrong). */
  servedAt: IsoDateTimeSchema,
  deadline: IsoDateTimeSchema,
});
export type QuizQuestion = z.infer<typeof QuizQuestionSchema>;

/** One answered question, as the app shows it after the tap. */
export const QuizAnswerSchema = z.object({
  index: z.int().min(0).max(19),
  /** The option tapped (0–3), or null: the time ran out. */
  chosen: z.int().min(0).max(3).nullable(),
  /** The right option (0–3), in this round's order. */
  correctOption: z.int().min(0).max(3),
  correct: z.boolean(),
  timedOut: z.boolean(),
  /** One short line on why ("Mitochondria make most of the cell's energy (ATP)."). */
  explanation: z.string().max(300),
});
export type QuizAnswer = z.infer<typeof QuizAnswerSchema>;

export const QuizResultSchema = z.object({
  correct: CountSchema,
  total: CountSchema,
  passed: z.boolean(),
  /** This pass earned an extra spin (false once today's quiz spins are all earned). */
  spinEarned: z.boolean(),
});
export type QuizResult = z.infer<typeof QuizResultSchema>;

export const QuizRoundSchema = z.object({
  id: IdSchema,
  subject: QuizSubjectSchema,
  /** Questions in the round. */
  total: z.int().min(1).max(20),
  passMark: z.int().min(1).max(20),
  secondsPerQuestion: z.int().min(1).max(600),
  /** Answered so far, in order. */
  answers: z.array(QuizAnswerSchema),
  /**
   * The question on screen while the round is open. Null once finished, and between questions: an answered question's
   * next one is served only when the app asks for it (POST quiz/rounds/:id/next). `question` and `result` both null:
   * ask for the next question.
   */
  question: QuizQuestionSchema.nullable(),
  /** Set once every question is answered (or timed out). */
  result: QuizResultSchema.nullable(),
});
export type QuizRound = z.infer<typeof QuizRoundSchema>;

/**
 * Why the quiz cannot start a round now (QuizTodayResponse.blocked, and the error code POST quiz/rounds refuses with):
 * - off: the quiz is switched off, or Spin & Win is off for customers (flags).
 * - closed: outside spin hours (1 PM to 1 AM).
 * - no_rounds_left: today's tries are used.
 * Staff phones can play, but a pass never earns them a spin (QuizResult.spinEarned false).
 */
export const QUIZ_BLOCK_REASONS = ['off', 'closed', 'no_rounds_left'] as const;
export type QuizBlockReason = (typeof QUIZ_BLOCK_REASONS)[number];

/** GET quiz/today */
export const QuizTodayResponseSchema = z.object({
  /** Switched on, and Spin & Win is on for customers. */
  enabled: z.boolean(),
  /** Inside spin hours (1 PM to 1 AM). */
  open: z.boolean(),
  spinDay: DayKeySchema.nullable(),
  /** The customer's study track (profile), or null: general subjects only. */
  study: StudySchema.nullable(),
  /** The customer said "Student" but has not said what they study yet: ask before the subject list. */
  needsStudy: z.boolean(),
  /** What the customer can pick, their own subjects first. */
  subjects: z.array(QuizSubjectSchema),
  rules: z.object({
    questions: CountSchema,
    passMark: CountSchema,
    secondsPerQuestion: CountSchema,
    roundsPerDay: CountSchema,
    spinsPerDay: CountSchema,
  }),
  roundsLeft: CountSchema,
  /** Extra spins earned today by passing, and how many of them are spun. */
  spinsEarned: CountSchema,
  spinsUsed: CountSchema,
  /** A round started and not finished (resume it); null when none. */
  activeRound: QuizRoundSchema.nullable(),
  /** Why a new round cannot start now (a plain string, so a reason added later never breaks an app); null: it can. */
  blocked: z.string().max(40).nullable(),
  /** Next 1 PM opening while closed. */
  opensAt: IsoDateTimeSchema.nullable(),
  /** The server's clock when it answered. */
  now: IsoDateTimeSchema,
});
export type QuizTodayResponse = z.infer<typeof QuizTodayResponseSchema>;

/** POST quiz/rounds (Idempotency-Key): starts a round and serves its first question. */
export const StartQuizRequestSchema = z.strictObject({ subjectId: QuizSubjectIdSchema });
export type StartQuizRequest = z.infer<typeof StartQuizRequestSchema>;
export const StartQuizResponseSchema = z.object({ round: QuizRoundSchema, now: IsoDateTimeSchema });
export type StartQuizResponse = z.infer<typeof StartQuizResponseSchema>;

/**
 * POST quiz/rounds/:id/answer. `index` must be the question on screen; sending the same index again answers with the
 * stored answer (a retry never answers twice). `choice` null: the time ran out on the phone. The answer never serves
 * the next question: POST quiz/rounds/:id/next does, when the customer taps Next.
 */
export const QuizAnswerRequestSchema = z.strictObject({
  index: z.int().min(0).max(19),
  choice: z.int().min(0).max(3).nullable(),
});
export type QuizAnswerRequest = z.infer<typeof QuizAnswerRequestSchema>;
export const QuizAnswerResponseSchema = z.object({ answer: QuizAnswerSchema, round: QuizRoundSchema, now: IsoDateTimeSchema });
export type QuizAnswerResponse = z.infer<typeof QuizAnswerResponseSchema>;

/**
 * POST quiz/rounds/:id/next (no body): serves the round's next question now and starts its clock. Asking again
 * changes nothing (the question already on screen keeps its clock), so a retry is safe without an Idempotency-Key.
 * A finished round, or one whose spin day is over, answers as it is (`result` set).
 */
export const QuizNextResponseSchema = z.object({ round: QuizRoundSchema, now: IsoDateTimeSchema });
export type QuizNextResponse = z.infer<typeof QuizNextResponseSchema>;
