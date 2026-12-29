/**
 * The words of the fun extras (W6d), as pure functions over the active skin's
 * copy: the "N days in a row" chip, a song's stars and the personal-best
 * line. The streak is days sung and nothing more, so it is shown in both
 * modes; stars and personal bests are learning mode's and the panels that
 * show them are hidden in karaoke mode. Checked in test/fun.test.ts.
 */
import type { PersonalBest } from '../analysis/stars';
import type { TakeReport } from '../analysis/score';
import {
  ESTIMATED_KEY_CHANCE_MAJOR,
  ESTIMATED_KEY_CHANCE_MINOR,
  MAX_ESTIMATED_CHANCE,
  MIN_ESTIMATED_NOTES,
  modeOfKeyName,
  STAR_MEASURE_LABELS,
  starMeasure,
  starsWithheld,
  takeStars,
} from '../analysis/stars';
import { streakLabel, streakOf } from '../analysis/streak';
import { copyFor, DEFAULT_SKIN, findSkin } from '../skins';
import type { Skin } from '../skins/types';

/** The skin in force: the one `data-skin` names on <html>, else Studio. */
export function activeSkin(doc: Document): Skin {
  return findSkin(doc.documentElement?.dataset?.skin) ?? DEFAULT_SKIN;
}

/** The chip's text for the days sung as of day number `today`; '' for none. */
export function streakChipText(days: readonly number[], today: number, skin: Skin): string {
  const { current } = streakOf(days, today);
  return streakLabel(current, copyFor(skin, 'dayInARow'), copyFor(skin, 'daysInARow'));
}

/** A song's stars in words ("2 of 3 stars"); '' when it has none. */
export function starsText(stars: number, skin: Skin): string {
  return stars > 0 ? copyFor(skin, 'songStars').replace('{n}', String(stars)) : '';
}

/**
 * The stars line of a take: the stars in words and the measure they were
 * earned on, so lenient Open stars never pass for Strict ones. Where random
 * notes would score something, it says how much, and shows even with no star,
 * so that a high share without one is explained; else '' for no star.
 */
export function starsLineFor(report: TakeReport, skin: Skin): string {
  const m = starMeasure(report);
  if (m === null) return '';
  const stars = takeStars(report);
  const shown = `${STAR_MEASURE_LABELS[m.id]} ${Math.round(m.value * 100)}%`;
  if (m.chance === 0) return stars > 0 ? `${starsText(stars, skin)} (${shown})` : '';
  const percent = Math.round(m.chance * 100);
  // Open's chance holds for the notes off the melody only, so it is worded so.
  const chance =
    m.id === 'keyFit' ? `random notes would be in key ${percent}% of the time` : `random notes would score ${percent}%`;
  // A skin's star copy celebrates, which would read as mockery of a zero.
  const words = stars > 0 ? starsText(stars, skin) : copyFor(DEFAULT_SKIN, 'songStars').replace('{n}', '0');
  return `${words} (${shown}; ${chance})`;
}

/** Why a take has no stars, where the singer would expect some; else ''. */
export function noStarsLine(report: TakeReport): string {
  if (!starsWithheld(report)) return '';
  if (report.voice?.reference !== 'estimated_key') {
    return 'No stars for this take: with no clear key, every note counts as within 50 c of some semitone.';
  }
  const mode = modeOfKeyName(report.voice.keyName) === 'major' ? 'major' : 'minor';
  const chance = mode === 'major' ? ESTIMATED_KEY_CHANCE_MAJOR : ESTIMATED_KEY_CHANCE_MINOR;
  // Below the limit, only the length of the take can have withheld the stars.
  if (chance < MAX_ESTIMATED_CHANCE) {
    return `No stars for this take: a key worked out from your own notes needs at least ${MIN_ESTIMATED_NOTES} of them to be starred against.`;
  }
  return `No stars for this take: its key was worked out from your own notes, and against a ${mode} key found that way random notes can score ${Math.round(chance * 100)}%.`;
}

/** Filled and empty star glyphs for a row, for example "★★☆". */
export function starGlyphs(stars: number): string {
  return '★'.repeat(stars) + '☆'.repeat(Math.max(0, 3 - stars));
}

/**
 * The personal-best line: the lead, the measure and both numbers. Where the
 * measured share did not rise, the pair would read as a mistake, so the line
 * says what did instead.
 */
export function personalBestText(best: PersonalBest, skin: Skin): string {
  const now = `${copyFor(skin, 'personalBest')}: ${STAR_MEASURE_LABELS[best.measure]} ${best.nowPercent}%`;
  return best.wasPercent === null
    ? `${now}, your furthest above random notes on this song.`
    : `${now}, up from ${best.wasPercent}%.`;
}
