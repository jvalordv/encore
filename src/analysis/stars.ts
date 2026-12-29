/**
 * Stars per song and personal bests, learning mode only (nothing here is read
 * in karaoke mode, which judges nothing). Each learning take has one primary
 * measure, a share between 0 and 1:
 *
 * - Strict with a melody: the in-tune share (notes within 50 c).
 * - No melody, Strict: the share of notes within 50 c of their tone (the
 *   voice section's measure against the song's or an estimated key).
 * - Open: the share of sung notes that were on the melody or, off it, in the
 *   song's key; with no melody that is the in-key share alone.
 *
 * Random pitches already score well against a scale, so stars count only the
 * share above chance, max(0, (share - c) / (1 - c)), where c is what random
 * notes would score: 0 for the melody; the scale's coverage for the song's
 * key (7/12 major, 9/12 minor, averaged over the notes' segments); a
 * simulated figure for a key estimated from the singing itself; and 1 for the
 * nearest semitone. Where c is 1 the measure cannot be missed, so there is no
 * measure and no stars; a key estimated from fewer notes than the simulation
 * covers counts as that too. Open applies chance to the key part only.
 *
 * The stars follow the best take of the song: 1 star from 60 % above chance,
 * 2 from 75 %, 3 from 90 % (docs/COACHING.md, "Stars"). A personal best is a
 * take whose share above chance, in whole percent, tops that of every earlier
 * take of the same song on the same measure. The chance itself may differ
 * between those takes: it moves a little with the notes judged. Pure, no DOM;
 * checked in test/stars.test.ts.
 */
import { scaleCoverage } from './key-fit';
import type { TakeReport } from './score';

/** Which share a take is starred on. */
export type StarMeasureId = 'inTune' | 'within50' | 'keyFit';

/** A take's primary measure. */
export interface StarMeasure {
  id: StarMeasureId;
  /** The measured share, 0..1, which is the number the singer is shown. */
  value: number;
  /** What random notes would score, 0..1 and below 1. */
  chance: number;
  /** The share above chance, 0..1, which the stars are counted on. */
  above: number;
}

/** Shares above chance at which a song earns stars one, two and three. */
export const STAR_CUTS: readonly [number, number, number] = [0.6, 0.75, 0.9];

/**
 * What random notes score against a key estimated from those same notes: more
 * than the scale's coverage, since the key is chosen to fit them. Simulated
 * with notes of uniformly random pitch (MIDI 48 to 72, 0.3 to 0.39 s) through
 * measureVoice with no key, keeping the takes that came out with an estimated
 * key. Mean within-50 c share by notes per take (12, 24, 48, 96, 200):
 *
 *   major  .846  .773  .719  .677  .645
 *   minor  .914  .868  .836  .810  .790
 *
 * from 20 000 takes each up to 48, 8 000 for 96 and 4 000 for 200; 3 to 5 %
 * of takes came out with a key of each mode. Each constant is the largest of
 * its row rounded up, pinned by a smaller re-run in test/stars.test.ts.
 */
export const ESTIMATED_KEY_CHANCE_MAJOR = 0.85;
/** The same for an estimated minor key; see ESTIMATED_KEY_CHANCE_MAJOR. */
export const ESTIMATED_KEY_CHANCE_MINOR = 0.92;
/** An estimated key with this chance or more is too lenient to star at all. */
export const MAX_ESTIMATED_CHANCE = 0.9;
/**
 * The shortest simulated take. A key fitted to fewer notes follows them more
 * closely than either constant allows for, so such a take is not starred.
 */
export const MIN_ESTIMATED_NOTES = 12;
/** Closer to 1 than this, a chance leaves nothing to miss. */
const NO_ROOM = 1e-9;

/** What each measure is called where a line names it. */
export const STAR_MEASURE_LABELS: Record<StarMeasureId, string> = {
  inTune: 'in tune on the melody',
  within50: 'notes within 50 c',
  keyFit: 'on the melody or in key',
};

/** Short forms of the measure names, for a library row. */
export const STAR_MEASURE_SHORT: Record<StarMeasureId, string> = {
  inTune: 'in tune',
  within50: 'within 50 c',
  keyFit: 'in key',
};

/** The fields of a stored take the stars read (a TakeSummary fits). */
export interface StarTake {
  id: string;
  songHash: string;
  createdAt: number;
  kind?: 'song' | 'mic-check';
  report?: TakeReport;
}

function keyShare(report: TakeReport): number | null {
  const f = report.freestyle;
  if (f === undefined) return null;
  const judged = f.inKey + f.offKey;
  return judged > 0 ? f.inKey / judged : null;
}

/** The mode a key's label ends in ("F# minor"), or null for none. */
export function modeOfKeyName(keyName: string | null | undefined): 'major' | 'minor' | null {
  if (keyName?.endsWith('major')) return 'major';
  return keyName?.endsWith('minor') ? 'minor' : null;
}

/**
 * The song-key chance of a take stored without one. A report that names one
 * key of the song gets that mode's coverage; any other gets the minor's, the
 * higher, so that an old take is never given more stars than it earned. An
 * estimated key's name is not the song's key, which is what Open judged by.
 */
export function storedKeyChance(report: TakeReport): number {
  const named = report.voice?.reference === 'song_key' ? modeOfKeyName(report.voice.keyName) : null;
  return scaleCoverage(named ?? 'minor');
}

/** What random notes would score on a Strict take with no melody. */
function within50Chance(report: TakeReport): number {
  const voice = report.voice;
  if (voice?.reference === 'chromatic') return 1;
  if (voice?.reference === 'estimated_key') {
    const chance =
      modeOfKeyName(voice.keyName) === 'major' ? ESTIMATED_KEY_CHANCE_MAJOR : ESTIMATED_KEY_CHANCE_MINOR;
    return chance >= MAX_ESTIMATED_CHANCE || voice.summary.judged < MIN_ESTIMATED_NOTES ? 1 : chance;
  }
  return voice?.summary.within50Chance ?? storedKeyChance(report);
}

/** The part of a share above chance, 0..1; null where chance leaves no miss. */
export function aboveChance(share: number, chance: number): number | null {
  if (1 - chance < NO_ROOM) return null;
  return Math.max(0, (share - chance) / (1 - chance));
}

/**
 * Whether a take had notes judged but earns no stars: Strict with no melody,
 * measured against a reference random notes cannot miss often enough (the
 * nearest semitone, an estimated key as lenient as MAX_ESTIMATED_CHANCE, or
 * one fitted to fewer than MIN_ESTIMATED_NOTES notes).
 */
export function starsWithheld(report: TakeReport): boolean {
  if (report.style === 'open' || report.noMelody !== true) return false;
  const within50 = report.voice?.summary.within50 ?? null;
  return within50 !== null && aboveChance(within50, within50Chance(report)) === null;
}

/** A measure whose whole share is judged against one chance. */
function measured(id: StarMeasureId, value: number, chance: number): StarMeasure | null {
  const above = aboveChance(value, chance);
  return above === null ? null : { id, value, chance, above };
}

/** Open: the melody part counts whole, the key part only above chance. */
function openMeasure(report: TakeReport): StarMeasure | null {
  const onMelody = report.noMelody === true ? null : (report.melodyShare ?? null);
  const key = keyShare(report);
  if (key === null) return onMelody === null ? null : measured('keyFit', onMelody, 0);
  const chance = report.freestyle?.keyChance ?? storedKeyChance(report);
  const aboveKey = aboveChance(key, chance);
  if (aboveKey === null) return null;
  const base = onMelody ?? 0;
  return { id: 'keyFit', value: base + (1 - base) * key, chance, above: base + (1 - base) * aboveKey };
}

/**
 * The take's primary measure; null when it has nothing to star on, which
 * includes a take whose stars are withheld (starsWithheld).
 */
export function starMeasure(report: TakeReport): StarMeasure | null {
  if (report.style === 'open') return openMeasure(report);
  if (report.noMelody === true) {
    const within50 = report.voice?.summary.within50 ?? null;
    return within50 === null ? null : measured('within50', within50, within50Chance(report));
  }
  return report.inTuneRate === null ? null : measured('inTune', report.inTuneRate, 0);
}

/** Whole stars, 0..3, for a share above chance. */
export function starsFor(above: number): number {
  // The dust allowance keeps a share sitting exactly on a cut above it.
  return STAR_CUTS.filter((cut) => above >= cut - 1e-9).length;
}

/** Stars of one take; 0 when it has no measure. */
export function takeStars(report: TakeReport): number {
  const m = starMeasure(report);
  return m === null ? 0 : starsFor(m.above);
}

function counts(take: StarTake): take is StarTake & { report: TakeReport } {
  return take.kind !== 'mic-check' && take.report !== undefined;
}

/** A song's stars and the measure they were earned on. */
export interface SongStars {
  stars: number;
  measure: StarMeasureId;
}

/**
 * Best stars within one measure per song: the measure of the song's latest
 * learning take, so a lenient Open take never lifts a later Strict result.
 */
export function songStarsBySong(takes: readonly StarTake[]): Record<string, SongStars> {
  const latest: Record<string, { at: number; measure: StarMeasureId }> = {};
  for (const take of takes) {
    if (!counts(take)) continue;
    const m = starMeasure(take.report);
    if (m === null) continue;
    const seen = latest[take.songHash];
    if (seen === undefined || take.createdAt >= seen.at) latest[take.songHash] = { at: take.createdAt, measure: m.id };
  }
  const out: Record<string, SongStars> = {};
  for (const take of takes) {
    if (!counts(take)) continue;
    const m = starMeasure(take.report);
    const want = latest[take.songHash];
    if (m === null || want === undefined || m.id !== want.measure) continue;
    const stars = Math.max(out[take.songHash]?.stars ?? 0, starsFor(m.above));
    out[take.songHash] = { stars, measure: m.id };
  }
  return out;
}

/** The best stars of `songHash` on its latest measure; 0 for none. */
export function bestStars(takes: readonly StarTake[], songHash: string): number {
  return songStarsBySong(takes)[songHash]?.stars ?? 0;
}

/** Best stars (see songStarsBySong) for every song that has a learning take. */
export function starsBySong(takes: readonly StarTake[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [hash, s] of Object.entries(songStarsBySong(takes))) out[hash] = s.stars;
  return out;
}

/** A take that beat the song's earlier best. */
export interface PersonalBest {
  measure: StarMeasureId;
  /** This take's measured share, in whole percent. */
  nowPercent: number;
  /**
   * The measured share of the earlier best, in whole percent; null where this
   * take's is no higher, so that only its share above chance rose.
   */
  wasPercent: number | null;
}

/**
 * Whether `take` beat the best earlier take of its song on its own measure,
 * going by the share above chance. The first take of a song, or a take
 * measured another way than all before it, has nothing to beat and is not a
 * personal best.
 */
export function personalBest(take: StarTake, all: readonly StarTake[]): PersonalBest | null {
  if (!counts(take)) return null;
  const mine = starMeasure(take.report);
  if (mine === null) return null;
  // The earlier best by share above chance, with the measured share it showed.
  let best: { above: number; value: number } | null = null;
  for (const other of all) {
    if (other.id === take.id || other.songHash !== take.songHash || !counts(other)) continue;
    if (other.createdAt > take.createdAt) continue;
    const m = starMeasure(other.report);
    if (m === null || m.id !== mine.id) continue;
    const above = Math.round(m.above * 100);
    const value = Math.round(m.value * 100);
    if (best === null || above > best.above || (above === best.above && value > best.value)) {
      best = { above, value };
    }
  }
  if (best === null || Math.round(mine.above * 100) <= best.above) return null;
  const now = Math.round(mine.value * 100);
  return { measure: mine.id, nowPercent: now, wasPercent: now > best.value ? best.value : null };
}
