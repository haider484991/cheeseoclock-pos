// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The daily quiz (docs/QUIZ-SPEC.md 2.1–2.3): GET quiz/today, POST quiz/rounds, POST quiz/rounds/:id/answer and
 * POST quiz/rounds/:id/next. A round is served one question at a time; the server keeps the answers and the clock, and
 * only shows a question's right answer once it is answered. A question's clock starts when it is served: the first
 * with the round, each next one when the app asks for it (the customer taps Next), so the time spent reading an
 * explanation is never taken from the next question. Passing a round earns one extra spin that spin day (POST
 * spin/extra, handlers/spin.ts). Every response carries the server's clock (`now`) for the app's countdown.
 */
import {
  addDays,
  flagsOf,
  isQuizSubjectId,
  nextOpeningAt,
  QUIZ_SUBJECTS,
  QuizAnswerRequestSchema,
  spinDayKey,
  StartQuizRequestSchema,
  subjectsFor,
  type QuizAnswer,
  type QuizAnswerResponse,
  type QuizBlockReason,
  type QuizNextResponse,
  type QuizRound,
  type QuizTodayResponse,
  type StartQuizResponse,
} from '@cheeseoclock/rewards-shared';

import type { EndpointInput, HandlerContext } from '../context';
import { fail } from '../errors';
import type { BankQuestion } from '../quiz/bank-types';
import {
  answerQuestion,
  correctOption,
  currentIndex,
  deadlineOf,
  earnsSpin,
  hasPassed,
  newRoundQuestions,
  QUIZ_FRESH_DAYS,
  rightAnswers,
  servedOptions,
  serveQuestion,
  subjectQuestions,
  type QuizBank,
} from '../quiz/engine';
import { lockCustomer } from '../repo/customers';
import {
  closeStaleQuizRounds,
  extraSpinsOn,
  insertQuizRound,
  quizQuestionsSeen,
  quizRoundById,
  quizRoundByKey,
  quizRoundsOn,
  quizSpinsEarnedOn,
  saveQuizRound,
  type QuizRoundRow,
} from '../repo/quiz';
import { quizBankFromDb } from '../repo/quiz-bank';
import { takeOrRefuse } from '../repo/rate-limit';
import { requireSession } from '../repo/sessions';
import { loadSettings } from '../repo/settings';
import { branchSettings } from './common';
import { cryptoRandom, isUuid, parseInput, requireIdempotencyKey } from './util';

/** POST quiz/rounds: at most this many calls an hour per customer (a day has 3 tries; retries count too). */
const QUIZ_START_LIMIT = { max: 30, minutes: 60 } as const;

/** The questions: the test's own bank, else rw_quiz_questions (never a bank in the code: the website's repo is public). */
function bankOf(ctx: HandlerContext): Promise<QuizBank> {
  return ctx.quizBank !== undefined ? Promise.resolve(ctx.quizBank) : quizBankFromDb(ctx.db, ctx.now);
}

function bankQuestion(bank: QuizBank, round: QuizRoundRow, id: string): BankQuestion | undefined {
  return subjectQuestions(bank, round.subject).find((q) => q.id === id);
}

/** A round as live: open, and started on the spin day now running. An open round of an earlier day counts as finished. */
function isLive(round: QuizRoundRow, spinDay: string | null): boolean {
  return round.status === 'open' && round.spinDay === spinDay;
}

/** The answered question at `index` as the app shows it after the tap. */
function answerView(round: QuizRoundRow, index: number, bank: QuizBank): QuizAnswer {
  const q = round.questions[index];
  if (q === undefined || q.answeredAt === null) throw new Error(`Question ${index} of round ${round.id} is not answered`);
  return {
    index,
    chosen: q.chosen,
    correctOption: correctOption(q.order),
    correct: q.correct === true,
    timedOut: q.timedOut === true,
    // A question taken out of the bank after it was asked keeps its answer, without the explanation.
    explanation: bankQuestion(bank, round, q.id)?.explain ?? '',
  };
}

/**
 * A round as the app sees it (QuizRound): the answered questions with their right answers, the question on screen
 * WITHOUT its answer, or the result once finished. `spinDay` is the spin day now (null while closed).
 */
export function quizRoundView(round: QuizRoundRow, bank: QuizBank, spinDay: string | null): QuizRound {
  const live = isLive(round, spinDay);
  const answers = round.questions.flatMap((q, i) => (q.answeredAt === null ? [] : [answerView(round, i, bank)]));
  const index = live ? currentIndex(round.questions) : null;
  let question: QuizRound['question'] = null;
  const stored = index === null ? undefined : round.questions[index];
  // Not served yet (between questions): null until POST quiz/rounds/:id/next serves it.
  if (index !== null && stored?.servedAt != null) {
    const bankQ = bankQuestion(bank, round, stored.id);
    // Question ids are never removed from the bank once live (bank/types.ts): a missing one is a bad deploy.
    if (bankQ === undefined || stored.servedAt === null) throw new Error(`Round ${round.id} cannot serve question ${index}`);
    const servedAt = new Date(stored.servedAt);
    question = {
      index,
      prompt: bankQ.q,
      options: servedOptions(bankQ, stored.order),
      servedAt: servedAt.toISOString(),
      deadline: deadlineOf(servedAt, round.secondsPerQuestion).toISOString(),
    };
  }
  const total = round.questions.length;
  let result: QuizRound['result'] = null;
  if (round.status === 'finished') {
    result = { correct: round.correctCount, total, passed: round.passed === true, spinEarned: round.spinEarned };
  } else if (!live) {
    // Never finished before its spin day ended: failed, no spin (2.1).
    result = { correct: rightAnswers(round.questions), total, passed: false, spinEarned: false };
  }
  return {
    id: round.id,
    subject: { id: round.subject, name: QUIZ_SUBJECTS[round.subject] },
    total,
    passMark: round.passMark,
    secondsPerQuestion: round.secondsPerQuestion,
    answers,
    question,
    result,
  };
}

/** GET quiz/today */
export async function quizToday(ctx: HandlerContext): Promise<QuizTodayResponse> {
  const { customer } = await requireSession(ctx);
  const settings = await branchSettings(ctx);
  // Its prize is a spin: on only while the wheel runs for customers (flagsOf: Spend on AND the till billing it).
  const enabled = flagsOf(settings, (await ctx.shop.storeStatus(ctx.now)).appCreditBilled).quizEnabled;
  const spinDay = spinDayKey(ctx.now);
  const bank = await bankOf(ctx);
  const rounds = spinDay === null ? [] : await quizRoundsOn(ctx.db, customer.id, spinDay);
  const open = rounds.find((r) => isLive(r, spinDay)) ?? null;
  const roundsLeft = Math.max(0, settings.quizRoundsPerDay - rounds.length);
  const spinsUsed = spinDay === null ? 0 : (await extraSpinsOn(ctx.db, customer.id, spinDay)).length;
  const activeRound = open === null ? null : quizRoundView(open, bank, spinDay);
  let blocked: QuizBlockReason | null = null;
  if (!enabled) blocked = 'off';
  else if (spinDay === null) blocked = 'closed';
  else if (activeRound === null && roundsLeft === 0) blocked = 'no_rounds_left';
  return {
    enabled,
    open: spinDay !== null,
    spinDay,
    study: customer.study,
    needsStudy: customer.profession === 'student' && customer.study === null,
    subjects: subjectsFor(customer.study)
      .filter((id) => subjectQuestions(bank, id).length >= settings.quizQuestionsPerRound)
      .map((id) => ({ id, name: QUIZ_SUBJECTS[id] })),
    rules: {
      questions: settings.quizQuestionsPerRound,
      passMark: settings.quizPassCorrect,
      secondsPerQuestion: settings.quizSecondsPerQuestion,
      roundsPerDay: settings.quizRoundsPerDay,
      // Staff phones can play but never earn a spin: 0, so the app promises none.
      spinsPerDay: customer.isStaff ? 0 : settings.quizSpinsPerDay,
    },
    roundsLeft,
    spinsEarned: rounds.filter((r) => r.spinEarned).length,
    spinsUsed,
    activeRound,
    blocked,
    opensAt: spinDay === null ? nextOpeningAt(ctx.now).toISOString() : null,
    now: ctx.now.toISOString(),
  };
}

/**
 * POST quiz/rounds (Idempotency-Key header): starts a round of the subject and serves its first question. A round
 * still open today is answered instead (never a second one); a retry with the same key answers with the same round.
 * Staff phones can play (a pass never earns them a spin). 30 calls an hour.
 */
export async function quizStart(ctx: HandlerContext, input: EndpointInput): Promise<StartQuizResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(StartQuizRequestSchema, input.body);
  const key = requireIdempotencyKey(input.idempotencyKey);
  const subject = body.subjectId;
  if (!isQuizSubjectId(subject)) fail('bad_request', 'The request is not valid');
  const { now, config } = ctx;
  // Its own transaction: a call refused later still counts.
  await ctx.db.tx((db) => takeOrRefuse(db, config.hashSecret, now, [{ bucket: 'quiz', key: session.customer.id, limit: QUIZ_START_LIMIT }]));
  // Read before the locked transaction so it stays short (as POST spin).
  const { appCreditBilled } = await ctx.shop.storeStatus(now);
  const bank = await bankOf(ctx);
  const stamp = now.toISOString();
  return ctx.db.tx(async (db) => {
    const customer = await lockCustomer(db, session.customer.id);
    const spinDay = spinDayKey(now);
    const repeat = await quizRoundByKey(db, customer.id, key);
    if (repeat) return { round: quizRoundView(repeat, bank, spinDay), now: stamp };
    const settings = await loadSettings(db, config.branchId);
    // Owner approved 2026-12-08 (quiz, via the user)
    if (!flagsOf(settings, appCreditBilled).quizEnabled) fail('quiz_off', 'The daily quiz is off right now.');
    // Owner approved 2026-12-08 (quiz, via the user)
    if (spinDay === null) fail('quiz_closed', 'The daily quiz opens at 1 PM.');
    await closeStaleQuizRounds(db, customer.id, spinDay, now);
    const today = await quizRoundsOn(db, customer.id, spinDay);
    const open = today.find((r) => r.status === 'open');
    if (open) return { round: quizRoundView(open, bank, spinDay), now: stamp };
    // Owner approved 2026-12-08 (quiz, via the user)
    if (today.length >= settings.quizRoundsPerDay) fail('no_rounds_left', 'No tries left today. Come back after 1 PM tomorrow.');
    const questions = subjectQuestions(bank, subject);
    if (!subjectsFor(customer.study).includes(subject) || questions.length < settings.quizQuestionsPerRound) {
      // Owner approved 2026-12-08 (quiz, via the user)
      fail('bad_request', 'That subject is not in your list. Pick another.');
    }
    const id = crypto.randomUUID();
    const round = await insertQuizRound(db, {
      id,
      customerId: customer.id,
      branchId: config.branchId,
      spinDay,
      subject,
      questions: newRoundQuestions({
        rng: ctx.random ?? cryptoRandom,
        ids: questions.map((q) => q.id),
        lastSeen: await quizQuestionsSeen(db, customer.id, subject, addDays(now, -(QUIZ_FRESH_DAYS + 1))),
        now,
        count: settings.quizQuestionsPerRound,
      }),
      passMark: settings.quizPassCorrect,
      secondsPerQuestion: settings.quizSecondsPerQuestion,
      createdAt: now,
      idempotencyKey: key,
    });
    return { round: quizRoundView(round, bank, spinDay), now: stamp };
  });
}

/**
 * POST quiz/rounds/:id/answer: the answer to the question on screen (`index`). The same index again answers with the
 * stored answer and changes nothing; any other index, a question not served yet, or a finished round, is
 * `wrong_question`. No choice, or an answer received more than 3 s after the deadline, is timed out (wrong). It never
 * serves the next question (POST quiz/rounds/:id/next does). The last answer finishes the round: passed with
 * `passMark` right, and a pass earns an extra spin while today's are under `quizSpinsPerDay` (never for staff). A round
 * already open may be finished even if the quiz is switched off meanwhile (no new round starts then).
 */
export async function quizAnswer(ctx: HandlerContext, input: EndpointInput): Promise<QuizAnswerResponse> {
  const session = await requireSession(ctx);
  const body = parseInput(QuizAnswerRequestSchema, input.body);
  const id = input.params?.id;
  // Owner approved 2026-12-08 (quiz, via the user)
  if (!isUuid(id)) fail('not_found', 'Quiz not found');
  const { now, config } = ctx;
  const bank = await bankOf(ctx);
  const stamp = now.toISOString();
  return ctx.db.tx(async (db) => {
    const round = await quizRoundById(db, id, session.customer.id, true);
    // Owner approved 2026-12-08 (quiz, via the user)
    if (round === null) fail('not_found', 'Quiz not found');
    const spinDay = spinDayKey(now);
    const stored = round.questions[body.index];
    // A retry of an answer already taken: the same answer, nothing changed.
    if (stored !== undefined && stored.answeredAt !== null) {
      return { answer: answerView(round, body.index, bank), round: quizRoundView(round, bank, spinDay), now: stamp };
    }
    if (stored === undefined || stored.servedAt === null || !isLive(round, spinDay) || currentIndex(round.questions) !== body.index) {
      // Owner approved 2026-12-08 (quiz, via the user)
      fail('wrong_question', 'That question is over. Here is where your quiz is now.');
    }
    const questions = round.questions.map((q, i) => (i === body.index ? answerQuestion(q, { choice: body.choice, now, secondsPerQuestion: round.secondsPerQuestion }) : q));
    const correct = rightAnswers(questions);
    let updated: QuizRoundRow;
    if (body.index + 1 < questions.length) {
      // Not served here: POST quiz/rounds/:id/next starts the next question's clock when the customer taps Next.
      updated = { ...round, questions, correctCount: correct };
    } else {
      const settings = await loadSettings(db, config.branchId);
      const passed = hasPassed(correct, round.passMark);
      const spinEarned = earnsSpin({
        passed,
        earnedToday: await quizSpinsEarnedOn(db, round.customerId, round.spinDay),
        spinsPerDay: settings.quizSpinsPerDay,
        isStaff: session.customer.isStaff,
      });
      updated = { ...round, questions, correctCount: correct, status: 'finished', passed, spinEarned, finishedAt: now };
    }
    await saveQuizRound(db, updated);
    return { answer: answerView(updated, body.index, bank), round: quizRoundView(updated, bank, spinDay), now: stamp };
  });
}

/**
 * POST quiz/rounds/:id/next: serves the round's next question now, which starts its clock (the customer tapped Next,
 * or the app resumed a round between questions). Asking again changes nothing: a question already on screen keeps its
 * clock, so a retry is safe. A finished round, or one whose spin day is over, answers as it is (its result shows). Like
 * an answer, it works even if the quiz was switched off meanwhile: an open round may be finished.
 */
export async function quizNext(ctx: HandlerContext, input: EndpointInput): Promise<QuizNextResponse> {
  const session = await requireSession(ctx);
  const id = input.params?.id;
  // Owner approved 2026-12-08 (quiz, via the user)
  if (!isUuid(id)) fail('not_found', 'Quiz not found');
  const { now } = ctx;
  const bank = await bankOf(ctx);
  return ctx.db.tx(async (db) => {
    const round = await quizRoundById(db, id, session.customer.id, true);
    // Owner approved 2026-12-08 (quiz, via the user)
    if (round === null) fail('not_found', 'Quiz not found');
    const spinDay = spinDayKey(now);
    const index = isLive(round, spinDay) ? currentIndex(round.questions) : null;
    const waiting = index === null ? undefined : round.questions[index];
    let current = round;
    if (index !== null && waiting !== undefined && waiting.servedAt === null) {
      const questions = round.questions.map((q, i) => (i === index ? serveQuestion(q, now) : q));
      current = { ...round, questions };
      await saveQuizRound(db, current);
    }
    return { round: quizRoundView(current, bank, spinDay), now: now.toISOString() };
  });
}
