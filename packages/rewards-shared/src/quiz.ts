// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The daily quiz's tracks and subjects (docs/QUIZ-SPEC.md, owner request 8 Dec 2026). Shared by the app (to ask "What
 * do you study?") and the server (to pick a round's questions). The questions themselves live only on the server
 * (server/src/quiz/bank): the app never holds a question with its answer.
 */

/** Matric = Class 9–10, Inter = Class 11–12 (FSc, ICS, I.Com, FA), University = degree. */
export const STUDY_LEVELS = ['matric', 'inter', 'university'] as const;
export type StudyLevel = (typeof STUDY_LEVELS)[number];

/** The groups of each level, as Pakistani boards and universities name them. Every id is unique across levels. */
export const STUDY_GROUPS = {
  matric: ['science_bio', 'science_computer', 'arts'],
  inter: ['pre_medical', 'pre_engineering', 'ics', 'icom', 'fa'],
  university: ['medical', 'engineering', 'computing', 'business', 'social_sciences', 'other'],
} as const satisfies Record<StudyLevel, readonly string[]>;
export type StudyGroup = (typeof STUDY_GROUPS)[StudyLevel][number];
export const ALL_STUDY_GROUPS: readonly StudyGroup[] = STUDY_LEVELS.flatMap((l) => STUDY_GROUPS[l]);

export function groupBelongsTo(level: StudyLevel, group: string): group is StudyGroup {
  return (STUDY_GROUPS[level] as readonly string[]).includes(group);
}

/**
 * Every question bank: `<level>.<subject>`, plus `general.*` for everyone. English names for the server and the owner;
 * the app shows its own words (features/quiz/words.ts) and falls back to these.
 */
export const QUIZ_SUBJECTS = {
  'matric.english': 'English',
  'matric.maths': 'Maths',
  'matric.physics': 'Physics',
  'matric.chemistry': 'Chemistry',
  'matric.biology': 'Biology',
  'matric.computer': 'Computer Science',
  'matric.general_science': 'General Science',
  'matric.pak_studies': 'Pakistan Studies',
  'inter.english': 'English',
  'inter.maths': 'Maths',
  'inter.physics': 'Physics',
  'inter.chemistry': 'Chemistry',
  'inter.biology': 'Biology',
  'inter.computer': 'Computer Science',
  'inter.accounting': 'Accounting',
  'inter.economics': 'Economics',
  'inter.psychology': 'Psychology',
  'university.english': 'English',
  'university.maths': 'Maths',
  'university.physics': 'Physics',
  'university.computing': 'Computing',
  'university.medical': 'Medical Sciences',
  'university.business': 'Business',
  'university.economics': 'Economics',
  'university.social': 'Social Sciences',
  'general.gk': 'General Knowledge',
  'general.reasoning': 'Brain Teasers',
} as const;
export type QuizSubjectId = keyof typeof QUIZ_SUBJECTS;
export const QUIZ_SUBJECT_IDS = Object.keys(QUIZ_SUBJECTS) as QuizSubjectId[];

export function isQuizSubjectId(id: string): id is QuizSubjectId {
  return Object.prototype.hasOwnProperty.call(QUIZ_SUBJECTS, id);
}

/** Everyone can play these, students or not. */
export const GENERAL_SUBJECTS: readonly QuizSubjectId[] = ['general.gk', 'general.reasoning'];

/** A group's own subjects, before the general ones. */
const GROUP_SUBJECTS: Record<StudyGroup, readonly QuizSubjectId[]> = {
  science_bio: ['matric.biology', 'matric.chemistry', 'matric.physics', 'matric.maths', 'matric.english', 'matric.pak_studies'],
  science_computer: ['matric.computer', 'matric.physics', 'matric.chemistry', 'matric.maths', 'matric.english', 'matric.pak_studies'],
  arts: ['matric.general_science', 'matric.maths', 'matric.english', 'matric.pak_studies'],
  pre_medical: ['inter.biology', 'inter.chemistry', 'inter.physics', 'inter.english'],
  pre_engineering: ['inter.maths', 'inter.physics', 'inter.chemistry', 'inter.english'],
  ics: ['inter.computer', 'inter.maths', 'inter.physics', 'inter.english'],
  icom: ['inter.accounting', 'inter.economics', 'inter.english'],
  fa: ['inter.psychology', 'inter.economics', 'inter.english'],
  medical: ['university.medical', 'university.english'],
  engineering: ['university.maths', 'university.physics', 'university.english'],
  computing: ['university.computing', 'university.maths', 'university.english'],
  business: ['university.business', 'university.economics', 'university.english'],
  social_sciences: ['university.social', 'university.economics', 'university.english'],
  other: ['university.english', 'university.economics'],
};

/** What a customer studies (ProfileSchema.study), or null: not a student, or not told us yet. */
export interface StudyTrack {
  level: StudyLevel;
  group: StudyGroup;
}

/** The subjects this customer can pick, their group's first, then the general ones. Not a student: general only. */
export function subjectsFor(study: StudyTrack | null): QuizSubjectId[] {
  const own = study !== null && groupBelongsTo(study.level, study.group) ? GROUP_SUBJECTS[study.group] : [];
  return [...own, ...GENERAL_SUBJECTS];
}
