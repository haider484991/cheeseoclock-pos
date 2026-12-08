// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { z } from 'zod';

/**
 * Customer names, as the shop's till can print them. The till prints in Code Page 437, so an Urdu name comes out as
 * "????" on the receipt's "Customer:" line. Names are kept to English (Latin) letters, spaces and . ' - only.
 */

/** The longest name a customer may save (CustomerNameSchema). */
export const CUSTOMER_NAME_MAX_LENGTH = 40;

const LETTER = /\p{L}/u;
const LATIN = /\p{Script=Latin}/u;
const MARK = /\p{M}/u;
/** Curly and modifier apostrophes (phone keyboards, WhatsApp names) print as a plain one: "D’Souza" -> "D'Souza". */
const APOSTROPHES = /[‘’ʻʼ]/g;

/** NFKC turns styled letters ("𝐀𝐥𝐢", "Ａｌｉ") and ligatures into plain ones. A runtime without it keeps the text. */
function compatible(raw: string): string {
  try {
    return raw.normalize('NFKC');
  } catch {
    return raw;
  }
}

function letterCount(s: string): number {
  return (s.match(/\p{Script=Latin}/gu) ?? []).length;
}

/**
 * The name as the till can print it (Code Page 437): Latin letters, spaces and . ' - only. Emoji, digits and symbols
 * are dropped. Null when the result has fewer than 2 letters, or when the name has any letter outside the Latin
 * script (an Urdu WhatsApp name: a half-name is worse than none). A name it returns always passes CustomerNameSchema,
 * so the Account form can start with it.
 */
export function printableName(raw: string | null): string | null {
  if (raw === null) return null;
  let out = '';
  for (const ch of compatible(raw).replace(APOSTROPHES, "'")) {
    if (LETTER.test(ch)) {
      if (!LATIN.test(ch)) return null;
      out += ch;
    } else if (ch === '.' || ch === "'" || ch === '-') {
      out += ch;
    } else if (!MARK.test(ch)) {
      // A space, or something dropped ("Ali🍔Raza" -> "Ali Raza"): either way the words stay apart. Accent marks
      // NFKC could not join to their letter are dropped without a space, so a word is never split.
      out += ' ';
    }
  }
  // It starts with a letter (CustomerNameSchema's rule) and ends without a loose space, hyphen or apostrophe.
  let name = out.replace(/ +/g, ' ').replace(/^[^\p{L}]+/u, '').replace(/[ '-]+$/, '');
  if (name.length > CUSTOMER_NAME_MAX_LENGTH) {
    const cut = name.slice(0, CUSTOMER_NAME_MAX_LENGTH + 1).lastIndexOf(' ');
    name = name.slice(0, cut > 0 ? cut : CUSTOMER_NAME_MAX_LENGTH).replace(/[ '-]+$/, '');
  }
  return letterCount(name) >= 2 ? name : null;
}

/** What a customer may save: English (Latin) letters, spaces and . ' - ; 2 to 40 characters, 2+ letters. */
export const CustomerNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(CUSTOMER_NAME_MAX_LENGTH)
  .regex(/^\p{Script=Latin}[\p{Script=Latin} .'-]*$/u, 'English letters only')
  .refine((s) => letterCount(s) >= 2, 'Two or more letters');
