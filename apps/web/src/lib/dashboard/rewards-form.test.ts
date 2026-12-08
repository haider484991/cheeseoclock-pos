/**
 * The dashboard's rewards settings form in plain words (lib/dashboard/rewards-form.ts): every setting the rewards
 * server keeps has one box, the boxes read and write whole paisa and basis points (never a float), Spin & Win stays
 * locked (spending and the credit switches are the owner's: phase 2), a save sends only what changed, the history reads
 * in words, and the levels carry the shop's menu names. The birthday gift (onboarding spec 3.4): its switch needs Spend
 * on, its amount's help line is worked out from the Spend settings, and the nightly job's status line turns red once
 * the job has stopped. The app launch offer (owner, 8 Dec 2026): its switch needs Spend on, its last day may be left
 * empty (no end date), its cap reads in rupees, and the welcome boxes it replaces say so while it is on.
 */
import { DEFAULT_SETTINGS, REWARD_SWITCHES, SAFE_FALLBACK_SETTINGS, addDays, dayKey, type RewardSettings } from '@cheeseoclock/rewards-shared';
import { describe, expect, it } from 'vitest';
import {
  ACTION_WORD,
  ALL_FIELDS,
  CREDIT_SWITCHES,
  LEVEL_WORD,
  LOCKED_SWITCHES,
  NEEDS_SPEND,
  QUIZ_HELP,
  QUIZ_NEEDS_SPIN,
  SETTING_GROUPS,
  SPEND_TILL_READY,
  SPEND_TILL_WAITING,
  SPIN_LOCKED,
  SPIN_NEEDS_SPEND,
  SPIN_TILL_WAITING,
  actorWord,
  birthdayUseNote,
  bpsToPercentText,
  centsToRupeesText,
  dayKeyWords,
  describeChange,
  fieldText,
  formatValue,
  launchQualifyingNote,
  launchWelcomeNote,
  levelWords,
  lockedReason,
  nightlyNote,
  parseField,
  pathKey,
  percentToBps,
  quizNote,
  quizPassNote,
  rupeesToCents,
  settingsPatch,
  spendNote,
  spendWaits,
  spinNote,
  turnsRewardsOn,
  valueAt,
  withValueAt,
  type SettingField,
} from './rewards-form';

/** Every leaf of a settings object as a dotted path (an array, like the reminder days, is one leaf). */
function leaves(node: unknown, prefix: string[] = []): string[] {
  if (typeof node === 'object' && node !== null && !Array.isArray(node)) {
    return Object.entries(node).flatMap(([k, v]) => leaves(v, [...prefix, k]));
  }
  return [prefix.join('.')];
}

const field = (key: string): SettingField => {
  const f = ALL_FIELDS.find((x) => pathKey(x.path) === key);
  if (!f) throw new Error(`no field ${key}`);
  return f;
};

describe('every setting has one box', () => {
  it('each leaf of the settings is one field, and each field is a leaf', () => {
    const keys = ALL_FIELDS.map((f) => pathKey(f.path));
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(leaves(DEFAULT_SETTINGS).sort());
  });

  it('every field has a label in words and a group with a title', () => {
    for (const g of SETTING_GROUPS) {
      expect(g.title.trim().length, g.id).toBeGreaterThan(0);
      for (const f of g.fields) expect(f.label.trim().length, pathKey(f.path)).toBeGreaterThan(0);
    }
  });

  it('every switch is a switch box, and nothing else is', () => {
    const switches = ALL_FIELDS.filter((f) => f.kind === 'switch').map((f) => pathKey(f.path));
    expect([...switches].sort()).toEqual([...REWARD_SWITCHES].sort());
  });
});

describe('locked: Spin & Win only (where REWARDS_SPIN_CLEARED is not set)', () => {
  it('the spin switch and every spin number are locked with the lock note', () => {
    expect(lockedReason(field('spinEnabled'))).toBe(SPIN_LOCKED);
    const spin = SETTING_GROUPS.find((g) => g.id === 'spin');
    expect(spin?.locked).toBe(SPIN_LOCKED);
    for (const f of spin?.fields ?? []) expect(lockedReason(f), pathKey(f.path)).toBe(SPIN_LOCKED);
    for (const f of ALL_FIELDS.filter((x) => /^(spin|orderSpin)/.test(x.path[0]))) {
      expect(lockedReason(f), pathKey(f.path)).not.toBeNull();
    }
  });

  it('REWARDS_SPIN_CLEARED lifts the Spin lock, and only that lock', () => {
    expect(lockedReason(field('spinEnabled'), true)).toBeNull();
    const spin = SETTING_GROUPS.find((g) => g.id === 'spin');
    for (const f of spin?.fields ?? []) expect(lockedReason(f, true), pathKey(f.path)).toBeNull();
  });

  it('phase 2 (APP CREDIT): spending and the credit-giving switches are the owner’s; only Spin stays locked', () => {
    expect(Object.keys(LOCKED_SWITCHES)).toEqual(['spinEnabled']);
    for (const key of ['spendEnabled', 'welcomeEnabled', 'referEnabled', 'lateApologyEnabled', 'birthdayEnabled', 'rewardsEnabled', 'levelsEnabled']) {
      expect(lockedReason(field(key)), key).toBeNull();
    }
    // The credit switches say they need Spend on (the rewards server refuses them otherwise).
    for (const key of ['welcomeEnabled', 'referEnabled', 'lateApologyEnabled', 'birthdayEnabled']) expect(field(key).help, key).toBe(NEEDS_SPEND);
  });

  it('the Spend switch says whether the till that last beat bills Cheese Cash', () => {
    expect(spendNote(true)).toBe(SPEND_TILL_READY);
    expect(spendNote(false)).toBe(SPEND_TILL_WAITING);
    expect(SPEND_TILL_WAITING).toMatch(/till update/);
  });

  it('the Spin switch says what it waits for: its prizes are Cheese Cash, so the till must bill it and Spend be on', () => {
    expect(spinNote(false, true)).toBe(SPIN_TILL_WAITING);
    expect(spinNote(false, false)).toBe(SPIN_TILL_WAITING);
    expect(spinNote(true, false)).toBe(SPIN_NEEDS_SPEND);
    expect(spinNote(true, true)).toBeNull();
    expect(SPIN_TILL_WAITING).toMatch(/till puts Cheese Cash on the bill/);
  });
});

describe('the birthday gift (onboarding spec 3.4)', () => {
  it('its switch sits after the sorry credit and needs Spend on; its group follows Late deliveries', () => {
    const switches = SETTING_GROUPS.find((g) => g.id === 'switches')?.fields.map((f) => pathKey(f.path)) ?? [];
    expect(switches.indexOf('birthdayEnabled')).toBe(switches.indexOf('lateApologyEnabled') + 1);
    expect(field('birthdayEnabled')).toMatchObject({ label: 'Birthday gift', kind: 'switch', help: NEEDS_SPEND });
    const ids = SETTING_GROUPS.map((g) => g.id);
    expect(ids.indexOf('birthday')).toBe(ids.indexOf('late') + 1);
    const group = SETTING_GROUPS.find((g) => g.id === 'birthday');
    expect(group?.title).toBe('Birthday gift');
    expect(group?.locked).toBeUndefined();
    expect(group?.fields.map((f) => pathKey(f.path))).toEqual(['birthdayCreditCents', 'birthdayValidDays']);
    expect(field('birthdayCreditCents')).toMatchObject({ label: 'Birthday gift', kind: 'rupees' });
    expect(field('birthdayValidDays')).toMatchObject({ label: 'Birthday gift lasts', kind: 'days', help: 'shop nights, from the birthday' });
  });

  it('the three new settings each have one box, and their numbers read back exactly', () => {
    for (const key of ['birthdayEnabled', 'birthdayCreditCents', 'birthdayValidDays']) expect(ALL_FIELDS.filter((f) => pathKey(f.path) === key), key).toHaveLength(1);
    expect(parseField(field('birthdayCreditCents'), fieldText(field('birthdayCreditCents'), 20_000))).toEqual({ value: 20_000 });
    expect(parseField(field('birthdayValidDays'), fieldText(field('birthdayValidDays'), 7))).toEqual({ value: 7 });
    expect(describeChange('birthdayCreditCents', 20_000, 30_000)).toEqual(['Birthday gift: Rs 200 → Rs 300']);
    expect(describeChange('birthdayEnabled', false, true)).toEqual(['Birthday gift: Off → On']);
  });

  it('the amount’s help says what one smallest spending order can use, from the Spend settings (never typed)', () => {
    expect(field('birthdayCreditCents').liveHelp).toBe(birthdayUseNote);
    expect(birthdayUseNote(DEFAULT_SETTINGS)).toBe('A Rs 1,000 order can use up to Rs 200 of it');
    expect(birthdayUseNote({ spendMinEligibleCents: 150_000, spendCapBps: 2000 })).toBe('A Rs 1,500 order can use up to Rs 300 of it');
    // The quote's cap is whole rupees, rounded down: 20% of Rs 1,000.50 is still Rs 200.
    expect(birthdayUseNote({ spendMinEligibleCents: 100_050, spendCapBps: 2000 })).toBe('A Rs 1,000.50 order can use up to Rs 200 of it');
  });

  it('the credit switches wait for Spend: greyed out while it is off in the form, free once it is on', () => {
    expect([...CREDIT_SWITCHES].sort()).toEqual(['birthdayEnabled', 'lateApologyEnabled', 'launchOfferEnabled', 'referEnabled', 'welcomeEnabled']);
    for (const key of CREDIT_SWITCHES) {
      expect(spendWaits(field(key), false), key).toBe(true);
      expect(spendWaits(field(key), true), key).toBe(false);
    }
    for (const key of ['rewardsEnabled', 'spendEnabled', 'levelsEnabled', 'spinEnabled', 'birthdayCreditCents', 'welcomeCreditCents']) {
      expect(spendWaits(field(key), false), key).toBe(false);
    }
  });
});

describe('the app launch offer (owner, 8 Dec 2026: the launch item’s price back is the welcome gift)', () => {
  it('its switch sits after the welcome gift, needs Spend on, and is a credit switch the server guards the same way', () => {
    const switches = SETTING_GROUPS.find((g) => g.id === 'switches')?.fields.map((f) => pathKey(f.path)) ?? [];
    expect(switches.indexOf('launchOfferEnabled')).toBe(switches.indexOf('welcomeEnabled') + 1);
    expect(field('launchOfferEnabled')).toMatchObject({ label: 'App launch offer', kind: 'switch', help: NEEDS_SPEND });
    expect(lockedReason(field('launchOfferEnabled'))).toBeNull();
    expect(CREDIT_SWITCHES).toContain('launchOfferEnabled');
    expect(spendWaits(field('launchOfferEnabled'), false)).toBe(true);
    expect(spendWaits(field('launchOfferEnabled'), true)).toBe(false);
    expect(REWARD_SWITCHES).toContain('launchOfferEnabled');
  });

  it('its group follows the welcome gift’s: the last day (may be empty) and the most one launch item pays back', () => {
    const ids = SETTING_GROUPS.map((g) => g.id);
    expect(ids.indexOf('launch')).toBe(ids.indexOf('welcome') + 1);
    const group = SETTING_GROUPS.find((g) => g.id === 'launch');
    expect(group?.title).toBe('App launch offer');
    expect(group?.locked).toBeUndefined();
    expect(group?.fields.map((f) => pathKey(f.path))).toEqual(['launchOfferEndsOn', 'launchCashbackMaxCents']);
    expect(field('launchOfferEndsOn')).toMatchObject({ label: 'Launch offer’s last day', kind: 'optionalDate' });
    expect(field('launchOfferEndsOn').help).toMatch(/Empty: no end date/);
    expect(field('launchCashbackMaxCents')).toMatchObject({ label: 'Most one launch item pays back', kind: 'rupees' });
    for (const key of ['launchOfferEnabled', 'launchOfferEndsOn', 'launchCashbackMaxCents']) {
      expect(ALL_FIELDS.filter((f) => pathKey(f.path) === key), key).toHaveLength(1);
    }
  });

  it('the last day: a real day, or an empty box for none (null); an impossible day says what to do', () => {
    const f = field('launchOfferEndsOn');
    expect(fieldText(f, null)).toBe('');
    expect(fieldText(f, '2027-01-31')).toBe('2027-01-31');
    expect(parseField(f, '')).toEqual({ value: null });
    expect(parseField(f, '   ')).toEqual({ value: null });
    expect(parseField(f, '2027-01-31')).toEqual({ value: '2027-01-31' });
    for (const bad of ['2027-02-30', '2027-13-01', '31-01-2027', 'soon']) expect(parseField(f, bad), bad).toEqual({ error: 'Pick a day, or leave it empty' });
    // A plain date box (the launch day) still needs a day.
    expect(parseField(field('launchDate'), '')).toEqual({ error: 'Pick a day' });
  });

  it('in words: "No end date" for none; the cap in rupees; the history says both', () => {
    expect(formatValue(field('launchOfferEndsOn'), null)).toBe('No end date');
    expect(formatValue(field('launchOfferEndsOn'), '2027-01-31')).toBe('2027-01-31');
    expect(formatValue(field('launchDate'), null)).toBe('–');
    expect(describeChange('launchOfferEndsOn', null, '2027-01-31')).toEqual(['Launch offer’s last day: No end date → 2027-01-31']);
    expect(describeChange('launchOfferEndsOn', '2027-01-31', null)).toEqual(['Launch offer’s last day: 2027-01-31 → No end date']);
    expect(describeChange('launchCashbackMaxCents', 45_000, 35_000)).toEqual(['Most one launch item pays back: Rs 450 → Rs 350']);
    expect(describeChange('launchOfferEnabled', false, true)).toEqual(['App launch offer: Off → On']);
  });

  it('the defaults: off, no end date, the cap at the launch pizza’s price; each reads back exactly', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ launchOfferEnabled: false, launchOfferEndsOn: null, launchCashbackMaxCents: 45_000 });
    expect(SAFE_FALLBACK_SETTINGS.launchOfferEnabled).toBe(false);
    const cap = field('launchCashbackMaxCents');
    expect(fieldText(cap, 45_000)).toBe('450');
    expect(parseField(cap, fieldText(cap, 45_000))).toEqual({ value: 45_000 });
    expect(parseField(cap, 'lots')).toEqual({ error: 'Type an amount in rupees, like 250' });
  });

  it('a save sends only the launch settings that changed', () => {
    const withDay = withValueAt(DEFAULT_SETTINGS, ['launchOfferEndsOn'], '2027-01-31');
    expect(settingsPatch(DEFAULT_SETTINGS, withDay)).toEqual({ launchOfferEndsOn: '2027-01-31' });
    expect(settingsPatch(withDay, DEFAULT_SETTINGS)).toEqual({ launchOfferEndsOn: null });
    expect(settingsPatch(DEFAULT_SETTINGS, withValueAt(DEFAULT_SETTINGS, ['launchCashbackMaxCents'], 35_000))).toEqual({ launchCashbackMaxCents: 35_000 });
  });

  it('while it is on, the welcome amount and the first order’s rule say they do not decide the welcome', () => {
    expect(field('welcomeCreditCents').liveHelp).toBe(launchWelcomeNote);
    expect(field('welcomeQualifyingFoodCents').liveHelp).toBe(launchQualifyingNote);
    expect(launchWelcomeNote({ launchOfferEnabled: false })).toBe('');
    expect(launchQualifyingNote({ launchOfferEnabled: false })).toBe('');
    expect(launchWelcomeNote({ launchOfferEnabled: true })).toBe('Not used while the app launch offer is on: the launch item’s price comes back instead');
    expect(launchQualifyingNote({ launchOfferEnabled: true })).toBe('While the app launch offer is on, this decides only the inviter’s Refer & Earn');
  });
});

describe('the daily quiz (owner, 8 Dec 2026: passing a round wins an extra spin)', () => {
  const QUIZ_NUMBERS = ['quizQuestionsPerRound', 'quizPassCorrect', 'quizSecondsPerQuestion', 'quizRoundsPerDay', 'quizSpinsPerDay'];

  it('its switch sits right after Spin & Win; its group follows Spin & Win’s, with the five numbers in plain words', () => {
    const switches = SETTING_GROUPS.find((g) => g.id === 'switches')?.fields.map((f) => pathKey(f.path)) ?? [];
    expect(switches.indexOf('quizEnabled')).toBe(switches.indexOf('spinEnabled') + 1);
    expect(field('quizEnabled')).toMatchObject({ label: 'Daily quiz', kind: 'switch', liveHelp: quizNote });
    const ids = SETTING_GROUPS.map((g) => g.id);
    expect(ids.indexOf('quiz')).toBe(ids.indexOf('spin') + 1);
    const group = SETTING_GROUPS.find((g) => g.id === 'quiz');
    expect(group?.title).toBe('Daily quiz');
    expect(group?.fields.map((f) => pathKey(f.path))).toEqual(QUIZ_NUMBERS);
    expect(group?.fields.map((f) => [f.label, f.kind])).toEqual([
      ['Questions in a round', 'count'],
      ['Right answers to pass', 'count'],
      ['Seconds per question', 'count'],
      ['Tries a day', 'count'],
      ['Extra spins a day', 'count'],
    ]);
    expect(field('quizPassCorrect').liveHelp).toBe(quizPassNote);
  });

  it('is not locked and does not wait for Spend (it pays nothing by itself); its switch says it needs Spin & Win', () => {
    for (const key of ['quizEnabled', ...QUIZ_NUMBERS]) {
      expect(lockedReason(field(key)), key).toBeNull();
      expect(spendWaits(field(key), false), key).toBe(false);
    }
    expect(Object.keys(LOCKED_SWITCHES)).not.toContain('quizEnabled');
    expect(CREDIT_SWITCHES).not.toContain('quizEnabled');
    expect(quizNote({ spinEnabled: false })).toBe(QUIZ_NEEDS_SPIN);
    expect(quizNote({ spinEnabled: true })).toBe(QUIZ_HELP);
    expect(QUIZ_NEEDS_SPIN).toBe('Its prize is an extra spin: needs Spin & Win on.');
  });

  it('the pass mark says out of how many, from the questions box as typed', () => {
    expect(quizPassNote(DEFAULT_SETTINGS)).toBe('out of 5 questions');
    expect(quizPassNote({ quizQuestionsPerRound: 8 })).toBe('out of 8 questions');
  });

  it('the defaults: off, rounds of 5, 4 to pass, 30 seconds, 3 tries, 2 extra spins; each reads back exactly', () => {
    expect(DEFAULT_SETTINGS.quizEnabled).toBe(false);
    expect(SAFE_FALLBACK_SETTINGS.quizEnabled).toBe(false);
    expect(QUIZ_NUMBERS.map((key) => valueAt(DEFAULT_SETTINGS, [key]))).toEqual([5, 4, 30, 3, 2]);
    for (const key of QUIZ_NUMBERS) {
      const f = field(key);
      expect(parseField(f, fieldText(f, valueAt(DEFAULT_SETTINGS, f.path))), key).toEqual({ value: valueAt(DEFAULT_SETTINGS, f.path) });
    }
    expect(parseField(field('quizSecondsPerQuestion'), 'half a minute')).toEqual({ error: 'Type a whole number' });
  });

  it('a save sends only what changed; the history says it in words', () => {
    const on = withValueAt(DEFAULT_SETTINGS, ['quizEnabled'], true);
    expect(settingsPatch(DEFAULT_SETTINGS, on)).toEqual({ quizEnabled: true });
    expect(settingsPatch(DEFAULT_SETTINGS, withValueAt(DEFAULT_SETTINGS, ['quizSpinsPerDay'], 1))).toEqual({ quizSpinsPerDay: 1 });
    expect(describeChange('quizEnabled', false, true)).toEqual(['Daily quiz: Off → On']);
    expect(describeChange('quizPassCorrect', 4, 3)).toEqual(['Right answers to pass: 4 → 3']);
    expect(describeChange('quizSecondsPerQuestion', 30, 45)).toEqual(['Seconds per question: 30 → 45']);
  });
});

describe('the nightly job’s status line (it alone pays birthday gifts)', () => {
  // 14:00 in Karachi on 10 Dec 2026.
  const now = new Date('2026-12-10T09:00:00Z');

  it('ran last night or the night before: a plain line with the day', () => {
    expect(nightlyNote('2026-12-10', now)).toEqual({ text: 'Nightly job last ran: 10 Dec', stale: false });
    expect(nightlyNote('2026-12-09', now)).toEqual({ text: 'Nightly job last ran: 9 Dec', stale: false });
  });

  it('older than yesterday in Karachi, or never: red, saying since when', () => {
    expect(nightlyNote('2026-12-08', now)).toEqual({ text: 'Birthday gifts are paid by the nightly job. It has not run since 8 Dec.', stale: true });
    expect(nightlyNote('2026-12-06', now).text).toBe('Birthday gifts are paid by the nightly job. It has not run since 6 Dec.');
    expect(nightlyNote(null, now)).toEqual({ text: 'Birthday gifts are paid by the nightly job. It has not run yet.', stale: true });
  });

  it('“yesterday” turns at Karachi midnight (19:00 UTC), not UTC midnight', () => {
    expect(nightlyNote('2026-12-08', new Date('2026-12-09T18:59:59Z')).stale).toBe(false);
    expect(nightlyNote('2026-12-08', new Date('2026-12-09T19:00:00Z')).stale).toBe(true);
  });

  it('agrees with the rewards server’s own Karachi days at any hour', () => {
    for (let h = 0; h < 48; h += 1) {
      const at = new Date(Date.UTC(2026, 11, 31, h, 30));
      expect(nightlyNote(dayKey(addDays(at, -1)), at).stale, at.toISOString()).toBe(false);
      expect(nightlyNote(dayKey(addDays(at, -2)), at).stale, at.toISOString()).toBe(true);
    }
  });

  it('days in words, with the year only where asked', () => {
    expect(dayKeyWords('2026-12-09')).toBe('9 Dec');
    expect(dayKeyWords('2027-08-14', true)).toBe('14 Aug 2027');
    expect(dayKeyWords('not a day')).toBe('not a day');
  });
});

describe('levels carry the shop’s menu names (keys unchanged)', () => {
  it('LEVEL_WORD: cheddar, gouda, parmesan are Crispy Signature, Cheesy Star, Crown Crust', () => {
    expect(LEVEL_WORD).toEqual({ cheddar: 'Crispy Signature', gouda: 'Cheesy Star', parmesan: 'Crown Crust' });
  });

  it('the form says the menu names, and no label or help names a cheese level', () => {
    expect(field('levelsEnabled').label).toBe('Levels (Cheesy Star and Crown Crust)');
    expect(field('levelCashbackBps.cheddar').label).toBe('Crispy Signature level cashback');
    expect(field('levelCashbackBps.gouda').label).toBe('Cheesy Star level cashback');
    expect(field('levelCashbackBps.parmesan').label).toBe('Crown Crust level cashback');
    expect(field('levelThresholds.gouda').label).toBe('Orders for Cheesy Star');
    expect(field('levelThresholds.parmesan').label).toBe('Orders for Crown Crust');
    for (const f of ALL_FIELDS) expect(`${f.label} ${f.help ?? ''}`, pathKey(f.path)).not.toMatch(/cheddar|gouda|parmesan/i);
    for (const g of SETTING_GROUPS) expect(`${g.title} ${g.locked ?? ''}`, g.id).not.toMatch(/cheddar|gouda|parmesan/i);
  });

  it('the keys stay the settings’ own (cheddar, gouda, parmesan)', () => {
    const levelPaths = ALL_FIELDS.filter((f) => f.path[0] === 'levelCashbackBps' || f.path[0] === 'levelThresholds').map((f) => pathKey(f.path));
    expect(levelPaths.sort()).toEqual([
      'levelCashbackBps.cheddar',
      'levelCashbackBps.gouda',
      'levelCashbackBps.parmesan',
      'levelThresholds.gouda',
      'levelThresholds.parmesan',
    ]);
  });

  it('a saved change and the server’s level sentence read in the menu names', () => {
    expect(describeChange('levelCashbackBps', { cheddar: 500, gouda: 600, parmesan: 700 }, { cheddar: 500, gouda: 650, parmesan: 700 })).toEqual([
      'Cheesy Star level cashback: 6% → 6.5%',
    ]);
    expect(levelWords('Parmesan needs more orders than Gouda')).toBe('Crown Crust needs more orders than Cheesy Star');
    expect(levelWords('Something else entirely')).toBe('Something else entirely');
  });
});

describe('rupees and percents in, whole paisa and basis points out', () => {
  it('rupees: commas, "Rs" and up to two decimals; anything else is refused', () => {
    expect(rupeesToCents('250')).toBe(25_000);
    expect(rupeesToCents('Rs 1,250.5')).toBe(125_050);
    expect(rupeesToCents('rs. 3,000')).toBe(300_000);
    expect(rupeesToCents('0.05')).toBe(5);
    expect(rupeesToCents(' 0 ')).toBe(0);
    for (const bad of ['', 'abc', '-5', '1.234', '1e3', '12.', '.5', 'Rs']) expect(rupeesToCents(bad), bad).toBeNull();
  });

  it('paisa back to rupees for a box', () => {
    expect(centsToRupeesText(25_000)).toBe('250');
    expect(centsToRupeesText(125_050)).toBe('1250.50');
    expect(centsToRupeesText(5)).toBe('0.05');
    expect(centsToRupeesText(0)).toBe('0');
  });

  it('percents: up to two decimals, "%" allowed; basis points are whole', () => {
    expect(percentToBps('5')).toBe(500);
    expect(percentToBps('2.5')).toBe(250);
    expect(percentToBps('2.55 %')).toBe(255);
    expect(percentToBps('0.01')).toBe(1);
    for (const bad of ['', 'five', '-1', '2.555', '1,5']) expect(percentToBps(bad), bad).toBeNull();
    expect(bpsToPercentText(250)).toBe('2.5');
    expect(bpsToPercentText(255)).toBe('2.55');
    expect(bpsToPercentText(205)).toBe('2.05');
    expect(bpsToPercentText(500)).toBe('5');
    expect(bpsToPercentText(1)).toBe('0.01');
  });

  it('every number reads back exactly as it was, in the plan and in the setup row', () => {
    for (const settings of [DEFAULT_SETTINGS, SAFE_FALLBACK_SETTINGS]) {
      for (const f of ALL_FIELDS) {
        if (f.kind === 'switch') continue;
        const value = valueAt(settings, f.path);
        const parsed = parseField(f, fieldText(f, value));
        expect(parsed, pathKey(f.path)).toEqual({ value });
        if ('value' in parsed && typeof parsed.value === 'number') expect(Number.isInteger(parsed.value), pathKey(f.path)).toBe(true);
      }
    }
  });

  it('a wrong box says what to type', () => {
    expect(parseField(field('baseCashbackBps'), 'lots')).toEqual({ error: 'Type a percent, like 5 or 2.5' });
    expect(parseField(field('welcomeCreditCents'), 'lots')).toEqual({ error: 'Type an amount in rupees, like 250' });
    expect(parseField(field('earnedExpiryDays'), '2.5')).toEqual({ error: 'Type a whole number' });
    expect(parseField(field('launchDate'), '2027-02-30')).toEqual({ error: 'Pick a day' });
    expect(parseField(field('expiryReminderDays'), '14, 3')).toEqual({ value: [14, 3] });
  });

  it('values in words', () => {
    expect(formatValue(field('baseCashbackBps'), 500)).toBe('5%');
    expect(formatValue(field('rewardsEnabled'), false)).toBe('Off');
    expect(formatValue(field('earnedExpiryDays'), 1)).toBe('1 day');
    expect(formatValue(field('earnedExpiryDays'), 90)).toBe('90 days');
    expect(formatValue(field('welcomeCreditCents'), 25_000)).toMatch(/^Rs\.? ?250$/);
  });
});

describe('a save sends only what changed', () => {
  it('a changed number inside a group sends the whole group, and nothing else', () => {
    const next = withValueAt(SAFE_FALLBACK_SETTINGS, ['levelCashbackBps', 'gouda'], 650);
    expect(SAFE_FALLBACK_SETTINGS.levelCashbackBps.gouda).toBe(DEFAULT_SETTINGS.levelCashbackBps.gouda);
    expect(settingsPatch(SAFE_FALLBACK_SETTINGS, next)).toEqual({
      levelCashbackBps: { ...SAFE_FALLBACK_SETTINGS.levelCashbackBps, gouda: 650 },
    });
    expect(settingsPatch(SAFE_FALLBACK_SETTINGS, SAFE_FALLBACK_SETTINGS)).toEqual({});
  });

  it('asks first only when rewards go from off to on', () => {
    const off: RewardSettings = SAFE_FALLBACK_SETTINGS;
    expect(turnsRewardsOn(off, { rewardsEnabled: true })).toBe(true);
    expect(turnsRewardsOn(off, { welcomeEnabled: true })).toBe(false);
    expect(turnsRewardsOn({ ...off, rewardsEnabled: true }, { rewardsEnabled: true })).toBe(false);
  });
});

describe('the history in words', () => {
  it('one line per changed number, with units', () => {
    expect(describeChange('baseCashbackBps', 500, 400)).toEqual([`${field('baseCashbackBps').label}: 5% → 4%`]);
    const gouda = field('levelCashbackBps.gouda');
    expect(describeChange('levelCashbackBps', { cheddar: 500, gouda: 600, parmesan: 700 }, { cheddar: 500, gouda: 650, parmesan: 700 })).toEqual([
      `${gouda.label}: 6% → 6.5%`,
    ]);
    expect(describeChange('rewardsEnabled', false, true)).toEqual([`${field('rewardsEnabled').label}: Off → On`]);
    expect(describeChange('somethingNew', 1, 2)).toEqual(['somethingNew: 1 → 2']);
  });

  it('who did it: a dashboard login by name, the setup, or the app', () => {
    const id = '01a0ed81-0000-7000-8000-00000000000a';
    const names = new Map([[id, 'Test Owner']]);
    expect(actorWord(`dash:${id}`, names)).toBe('Test Owner');
    expect(actorWord('dash:01a0ed81-0000-7000-8000-00000000000b', names)).toBe('A removed dashboard login');
    expect(actorWord('system:0001_rewards', names)).toBe('Setup (every reward off)');
    expect(actorWord('app:someone', names)).toBe('The app’s owner screen');
    expect(actorWord(null, names)).toBe('Nobody yet');
  });

  it('every admin action has words', () => {
    for (const action of ['queue_approve', 'queue_block', 'queue_undo', 'staff_on', 'staff_off', 'customer_delete', 'item_cost_set', 'item_cost_clear']) {
      expect(ACTION_WORD[action], action).toBeTruthy();
    }
  });
});
