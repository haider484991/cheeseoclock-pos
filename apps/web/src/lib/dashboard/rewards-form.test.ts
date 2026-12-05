/**
 * The dashboard's rewards settings form in plain words (lib/dashboard/rewards-form.ts): every setting the rewards
 * server keeps has one box, the boxes read and write whole paisa and basis points (never a float), Spin & Win and
 * spending stay locked, a save sends only what changed, and the history reads in words.
 */
import { DEFAULT_SETTINGS, REWARD_SWITCHES, SAFE_FALLBACK_SETTINGS, type RewardSettings } from '@cheeseoclock/rewards-shared';
import { describe, expect, it } from 'vitest';
import {
  ACTION_WORD,
  ALL_FIELDS,
  LOCKED_SWITCHES,
  SETTING_GROUPS,
  SPEND_LOCKED,
  CREDIT_LOCKED,
  SPIN_LOCKED,
  actorWord,
  bpsToPercentText,
  centsToRupeesText,
  describeChange,
  fieldText,
  formatValue,
  lockedReason,
  parseField,
  pathKey,
  percentToBps,
  rupeesToCents,
  settingsPatch,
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

describe('locked: Spin & Win (a lawyer first) and spending Cheese Cash (a till update first)', () => {
  it('the spin switch and every spin number are locked with the lawyer note', () => {
    expect(lockedReason(field('spinEnabled'))).toBe(SPIN_LOCKED);
    const spin = SETTING_GROUPS.find((g) => g.id === 'spin');
    expect(spin?.locked).toBe(SPIN_LOCKED);
    for (const f of spin?.fields ?? []) expect(lockedReason(f), pathKey(f.path)).toBe(SPIN_LOCKED);
    for (const f of ALL_FIELDS.filter((x) => /^(spin|orderSpin)/.test(x.path[0]))) {
      expect(lockedReason(f), pathKey(f.path)).not.toBeNull();
    }
  });

  it('spending and the credit-giving switches are locked; the rest can be changed', () => {
    expect(lockedReason(field('spendEnabled'))).toBe(SPEND_LOCKED);
    for (const key of ['welcomeEnabled', 'referEnabled', 'lateApologyEnabled']) expect(lockedReason(field(key)), key).toBe(CREDIT_LOCKED);
    expect(Object.keys(LOCKED_SWITCHES).sort()).toEqual(['lateApologyEnabled', 'referEnabled', 'spendEnabled', 'spinEnabled', 'welcomeEnabled']);
    for (const key of ['rewardsEnabled', 'levelsEnabled']) {
      expect(lockedReason(field(key)), key).toBeNull();
    }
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
