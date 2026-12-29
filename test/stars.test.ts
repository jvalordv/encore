/**
 * Tests for stars and personal bests (src/analysis/stars.ts): each style's
 * primary measure, the share above what random notes would score, the star cut
 * points, the best per song, and what counts as beating the earlier best. The
 * chances themselves are checked against seeded random takes.
 */
import { describe, expect, it } from 'vitest';
import { scoreTake } from '../src/analysis/open-score';
import type { TakeReport } from '../src/analysis/score';
import {
  aboveChance,
  bestStars,
  ESTIMATED_KEY_CHANCE_MAJOR,
  ESTIMATED_KEY_CHANCE_MINOR,
  personalBest,
  songStarsBySong,
  starMeasure,
  starsBySong,
  starsFor,
  starsWithheld,
  storedKeyChance,
  takeStars,
} from '../src/analysis/stars';
import type { StarTake } from '../src/analysis/stars';
import { measureVoice } from '../src/analysis/voice';
import type { KeyMap } from '../src/service/types';

function report(over: Partial<TakeReport> = {}): TakeReport {
  return {
    notesCovered: 10,
    notesSung: 10,
    inTuneRate: 0.5,
    frames: { hit: 0, okay: 0, miss: 0 },
    timingBiasS: null,
    notes: [],
    worstPhrases: [],
    songRange: { lowMidi: 60, highMidi: 72, highAtS: 1 },
    sungRange: { lowMidi: 60, highMidi: 72 },
    ...over,
  };
}

const freestyle = (inKey: number, offKey: number) => ({
  inKey,
  offKey,
  unclear: 0,
  passing: 0,
  offNotes: [],
  keyStatus: 'clear' as const,
});

/** A Strict no-melody report measured against `reference`. */
const voiceOnly = (
  reference: 'song_key' | 'estimated_key' | 'chromatic',
  within50: number | null,
  keyName: string | null = reference === 'chromatic' ? null : 'C major',
  within50Chance?: number,
  judged = 12,
): TakeReport =>
  report({
    noMelody: true,
    inTuneRate: null,
    voice: { reference, keyName, summary: { judged, within50, within50Chance } } as TakeReport['voice'],
  });

const take = (id: string, at: number, r: TakeReport | undefined, extra: Partial<StarTake> = {}): StarTake => ({
  id,
  songHash: 'h1',
  createdAt: at,
  report: r,
  ...extra,
});

/** A small deterministic generator, so random takes are the same every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tracker frames of one note per pitch, 0.3 to 0.39 s long, 0.12 s apart. */
function sing(midis: readonly number[], rand: () => number = () => 0.5): { t: number; f0: number }[] {
  const out: { t: number; f0: number }[] = [];
  let slot = 0;
  for (const midi of midis) {
    const length = 30 + Math.floor(rand() * 10);
    for (let i = 0; i < length; i++) out.push({ t: (slot + i) * 0.01, f0: 440 * 2 ** ((midi - 69) / 12) });
    slot += length + 12;
  }
  return out;
}

const randomPitches = (n: number, rand: () => number): number[] => Array.from({ length: n }, () => 48 + 24 * rand());

const keyMap = (...segments: Array<[number, number, 'major' | 'minor']>): KeyMap => ({
  tuning_cents: 0,
  segments: segments.map(([start_s, tonic, mode], i) => ({
    start_s,
    end_s: segments[i + 1]?.[0] ?? 1000,
    tonic,
    mode,
    confidence: 0.9,
  })),
});

/** A Strict no-melody report of `frames` against `key`. */
const strictAgainst = (frames: { t: number; f0: number }[], key: KeyMap): TakeReport =>
  report({ noMelody: true, inTuneRate: null, voice: measureVoice(frames, key) });

describe('the share above chance', () => {
  const stars = (share: number, chance: number): number => starsFor(aboveChance(share, chance) ?? -1);

  it('moves each star cut up by the chance', () => {
    // The measured share at which 1, 2 and 3 stars start, per chance level.
    const cases: Array<[number, [number, number, number]]> = [
      [0, [0.6, 0.75, 0.9]],
      [7 / 12, [5 / 6, 43 / 48, 23 / 24]],
      [9 / 12, [0.9, 0.9375, 0.975]],
      [0.85, [0.94, 0.9625, 0.985]],
    ];
    for (const [chance, cuts] of cases) {
      cuts.forEach((share, i) => {
        expect(stars(share, chance), `${share} at ${chance}`).toBe(i + 1);
        expect(stars(share - 0.001, chance), `under ${share} at ${chance}`).toBe(i);
      });
    }
  });

  it('is zero at or below chance, and nothing where chance cannot be missed', () => {
    expect(aboveChance(7 / 12, 7 / 12)).toBe(0);
    expect(aboveChance(0.2, 7 / 12)).toBe(0);
    expect(aboveChance(1, 7 / 12)).toBeCloseTo(1, 12);
    expect(aboveChance(1, 1)).toBeNull();
    expect(aboveChance(1, 1 - 1e-12)).toBeNull();
  });
});

describe('random notes against the song key', () => {
  for (const [mode, coverage] of [['major', 7 / 12], ['minor', 9 / 12]] as const) {
    it(`average the ${mode} scale's coverage and earn no star`, () => {
      const rand = mulberry32(mode === 'major' ? 1 : 2);
      const key = keyMap([0, 2, mode]);
      let sum = 0;
      for (let i = 0; i < 10; i++) {
        const r = strictAgainst(sing(randomPitches(200, rand), rand), key);
        expect(r.voice?.summary.within50Chance).toBeCloseTo(coverage, 12);
        expect(takeStars(r)).toBe(0);
        sum += r.voice?.summary.within50 ?? 0;
      }
      expect(Math.abs(sum / 10 - coverage)).toBeLessThan(0.02);
    });
  }

  it('leave three stars to a take sung on the scale', () => {
    const r = strictAgainst(sing([60, 62, 64, 65, 67, 69, 71, 72]), keyMap([0, 0, 'major']));
    expect(starMeasure(r)).toMatchObject({ value: 1, above: 1 });
    expect(takeStars(r)).toBe(3);
  });
});

describe('the chance stored with a take', () => {
  // Three notes in the major segment, one in the minor, and a passing blip.
  const key = keyMap([0, 0, 'major'], [1.5, 9, 'minor']);
  const frames = [...sing([60, 62, 64, 69]), ...Array.from({ length: 10 }, (_, i) => ({ t: 2 + i * 0.01, f0: 440 }))];
  const mean = (3 * (7 / 12) + 9 / 12) / 4;

  it('is the mean coverage over the judged notes of mixed segments', () => {
    const voice = measureVoice(frames, key);
    expect(voice.summary.judged).toBe(4);
    expect(voice.summary.within50Chance).toBeCloseTo(mean, 12);
    const open = scoreTake(
      frames.map((f) => ({ ...f, clarity: 0.95, rms: 0.1 })),
      null,
      { style: 'open', octaveInvariant: true, key, freeSpans: [] },
    );
    expect(open.freestyle?.passing).toBe(1);
    expect(open.freestyle?.keyChance).toBeCloseTo(mean, 12);
  });

  it('is left out where there is no song key to take it from', () => {
    expect(measureVoice(frames, null).summary.within50Chance).toBeUndefined();
  });
});

describe('a take stored before the chance was kept', () => {
  const open = (voice?: TakeReport['voice'], keyChance?: number): TakeReport =>
    report({ style: 'open', noMelody: true, voice, freestyle: { ...freestyle(9, 1), keyChance } });
  const voiceOf = (r: TakeReport): TakeReport['voice'] => r.voice;

  it('uses the one song key it names, else the minor coverage', () => {
    expect(storedKeyChance(voiceOnly('song_key', 1, 'D major'))).toBeCloseTo(7 / 12, 12);
    expect(storedKeyChance(voiceOnly('song_key', 1, 'D minor'))).toBeCloseTo(9 / 12, 12);
    expect(storedKeyChance(voiceOnly('song_key', 1, null))).toBeCloseTo(9 / 12, 12);
    expect(storedKeyChance(report())).toBeCloseTo(9 / 12, 12);
    expect(starMeasure(voiceOnly('song_key', 0.9, 'D major'))?.chance).toBeCloseTo(7 / 12, 12);
    expect(starMeasure(voiceOnly('song_key', 0.9, null))?.chance).toBeCloseTo(9 / 12, 12);
    expect(starMeasure(open(voiceOf(voiceOnly('song_key', 1, 'C major'))))?.chance).toBeCloseTo(7 / 12, 12);
    // An estimated key's name is not the key Open judged the notes by.
    expect(starMeasure(open(voiceOf(voiceOnly('estimated_key', 1, 'C major'))))?.chance).toBeCloseTo(9 / 12, 12);
    expect(starMeasure(open(undefined, 0.6))?.chance).toBe(0.6);
  });

  it('uses the simulated constant of its mode for an estimated key', () => {
    expect(starMeasure(voiceOnly('estimated_key', 1, 'G major'))?.chance).toBe(ESTIMATED_KEY_CHANCE_MAJOR);
    const minor = voiceOnly('estimated_key', 1, 'E minor');
    expect(starMeasure(minor)).toBeNull();
    expect(starsWithheld(minor)).toBe(true);
    expect(starsWithheld(voiceOnly('estimated_key', 1, 'G major'))).toBe(false);
  });

  it('gives no stars against a key estimated from fewer notes than were simulated', () => {
    const of = (judged: number): TakeReport => voiceOnly('estimated_key', 1, 'G major', undefined, judged);
    expect(starMeasure(of(11))).toBeNull();
    expect(starsWithheld(of(11))).toBe(true);
    expect(takeStars(of(11))).toBe(0);
    expect(starsWithheld(of(12))).toBe(false);
    expect(takeStars(of(12))).toBe(3);
    // The song's key was not fitted to the notes, so length does not matter.
    expect(takeStars(voiceOnly('song_key', 1, 'G major', 7 / 12, 6))).toBe(3);
  });
});

describe('the chance of an estimated key', () => {
  it('matches a seeded simulation of random takes', () => {
    const measured = { major: 0, minor: 0 };
    for (const n of [12, 24]) {
      const rand = mulberry32(7 + n);
      const shares: Record<'major' | 'minor', number[]> = { major: [], minor: [] };
      for (let i = 0; i < 2500; i++) {
        const voice = measureVoice(sing(randomPitches(n, rand), rand), null);
        if (voice.reference !== 'estimated_key') continue;
        const mode = voice.keyName?.endsWith('major') ? 'major' : 'minor';
        shares[mode].push(voice.summary.within50 ?? 0);
      }
      for (const mode of ['major', 'minor'] as const) {
        expect(shares[mode].length).toBeGreaterThanOrEqual(30);
        const mean = shares[mode].reduce((a, b) => a + b, 0) / shares[mode].length;
        measured[mode] = Math.max(measured[mode], mean);
      }
    }
    expect(Math.abs(measured.major - ESTIMATED_KEY_CHANCE_MAJOR)).toBeLessThan(0.04);
    expect(Math.abs(measured.minor - ESTIMATED_KEY_CHANCE_MINOR)).toBeLessThan(0.04);
  }, 60_000);
});

describe('starsFor', () => {
  it('cuts at 60, 75 and 90 percent', () => {
    expect([0, 0.59, 0.6, 0.74, 0.75, 0.89, 0.9, 1].map(starsFor)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
  });
});

describe('starMeasure', () => {
  it('uses the in-tune share for Strict with a melody, and treats an old report as Strict', () => {
    expect(starMeasure(report({ inTuneRate: 0.8 }))).toEqual({ id: 'inTune', value: 0.8, chance: 0, above: 0.8 });
    expect(starMeasure(report({ style: 'strict', inTuneRate: 0.4 }))).toMatchObject({ id: 'inTune', value: 0.4 });
    expect(starMeasure(report({ inTuneRate: null }))).toBeNull();
  });

  it('uses the within-50-cents share when there is no melody', () => {
    const keyed = starMeasure(voiceOnly('song_key', 0.875, 'C major', 7 / 12));
    expect(keyed).toMatchObject({ id: 'within50', value: 0.875, chance: 7 / 12 });
    expect(keyed?.above).toBeCloseTo(0.7, 10);
    expect(starMeasure(voiceOnly('estimated_key', 0.7))).toMatchObject({ id: 'within50', value: 0.7, above: 0 });
    expect(starMeasure(report({ noMelody: true, inTuneRate: null }))).toBeNull();
  });

  it('gives no measure against the nearest semitone, where 50 c cannot be missed', () => {
    const chromatic = voiceOnly('chromatic', 1);
    expect(starMeasure(chromatic)).toBeNull();
    expect(takeStars(chromatic)).toBe(0);
    expect(starsWithheld(chromatic)).toBe(true);
    // Nothing is withheld where there was nothing to judge, a key to judge
    // against, a melody, or Open's own measure.
    expect(starsWithheld(voiceOnly('chromatic', null))).toBe(false);
    expect(starsWithheld(voiceOnly('estimated_key', 1))).toBe(false);
    expect(starsWithheld(voiceOnly('song_key', 1, 'A minor'))).toBe(false);
    expect(starsWithheld(report({ voice: chromatic.voice }))).toBe(false);
    expect(starsWithheld({ ...chromatic, style: 'open' })).toBe(false);
  });

  it('uses on-melody plus in-key for Open, and the key share alone with no melody', () => {
    const open = report({ style: 'open', melodyShare: 0.5, freestyle: { ...freestyle(3, 1), keyChance: 7 / 12 } });
    expect(starMeasure(open)?.id).toBe('keyFit');
    expect(starMeasure(open)?.value).toBeCloseTo(0.5 + 0.5 * 0.75, 10);
    // Only the key part is measured against chance: (0.75 - 7/12) / (5/12).
    expect(starMeasure(open)?.above).toBeCloseTo(0.5 + 0.5 * 0.4, 10);
    const none = report({ style: 'open', noMelody: true, melodyShare: 0, freestyle: freestyle(9, 1) });
    expect(starMeasure(none)?.value).toBeCloseTo(0.9, 10);
    expect(starMeasure(report({ style: 'open', melodyShare: 0.7 }))?.value).toBe(0.7);
    expect(starMeasure(report({ style: 'open', melodyShare: null }))).toBeNull();
  });
});

describe('best stars per song', () => {
  const takes = [
    take('a', 1, report({ inTuneRate: 0.65 })),
    take('b', 2, report({ inTuneRate: 0.95 })),
    take('c', 3, report({ inTuneRate: 0.99 }), { kind: 'mic-check' }),
    take('d', 4, undefined),
    take('e', 5, report({ inTuneRate: 0.8 }), { songHash: 'h2' }),
  ];

  it('takes the best learning take and leaves out Mic check and karaoke takes', () => {
    expect(bestStars(takes, 'h1')).toBe(3);
    expect(bestStars(takes, 'h2')).toBe(2);
    expect(bestStars(takes, 'nope')).toBe(0);
    expect(starsBySong(takes)).toEqual({ h1: 3, h2: 2 });
    expect(takeStars(report({ inTuneRate: 0.3 }))).toBe(0);
  });
});

describe('personalBest', () => {
  it('names both numbers when a take tops the earlier best', () => {
    const all = [take('a', 1, report({ inTuneRate: 0.7 })), take('b', 2, report({ inTuneRate: 0.64 })), take('c', 3, report({ inTuneRate: 0.82 }))];
    expect(personalBest(all[2], all)).toEqual({ measure: 'inTune', nowPercent: 82, wasPercent: 70 });
  });

  it('is not a best when it only ties, falls short, or is the first take', () => {
    const all = [take('a', 1, report({ inTuneRate: 0.7 })), take('b', 2, report({ inTuneRate: 0.7 })), take('c', 3, report({ inTuneRate: 0.5 }))];
    expect(personalBest(all[1], all)).toBeNull();
    expect(personalBest(all[2], all)).toBeNull();
    expect(personalBest(all[0], all)).toBeNull();
  });

  it('compares only like with like: another measure, song or a Mic check take is not an earlier best', () => {
    const open = take('o', 1, report({ style: 'open', melodyShare: 0.95 }));
    const other = take('x', 1, report({ inTuneRate: 0.99 }), { songHash: 'h2' });
    const mic = take('m', 1, report({ inTuneRate: 0.99 }), { kind: 'mic-check' });
    const strict = take('s', 2, report({ inTuneRate: 0.6 }));
    expect(personalBest(strict, [open, other, mic, strict])).toBeNull();
    const earlier = take('e', 1, report({ inTuneRate: 0.5 }));
    expect(personalBest(strict, [open, other, mic, earlier, strict])?.wasPercent).toBe(50);
  });

  it('compares takes of one song whose chances differ a little', () => {
    const first = take('a', 1, voiceOnly('song_key', 0.8, 'C major', 0.62));
    const second = take('b', 2, voiceOnly('song_key', 0.85, 'C major', 0.64));
    // 47 % above chance, then 58 %.
    expect(personalBest(second, [first, second])).toEqual({ measure: 'within50', nowPercent: 85, wasPercent: 80 });
    expect(personalBest(first, [first, second])).toBeNull();
  });

  it('drops the earlier number where only the share above chance rose', () => {
    const minor = take('a', 1, voiceOnly('song_key', 0.85, 'A minor', 0.75));
    const major = take('b', 2, voiceOnly('song_key', 0.82, 'C major', 0.62));
    // 40 % above chance, then 53 %, on a lower measured share.
    expect(personalBest(major, [minor, major])).toEqual({ measure: 'within50', nowPercent: 82, wasPercent: null });
  });

  it('is not a best when the measured share rose but the share above chance fell', () => {
    const major = take('a', 1, voiceOnly('song_key', 0.8, 'C major', 7 / 12));
    const minor = take('b', 2, voiceOnly('song_key', 0.82, 'A minor', 9 / 12));
    expect(personalBest(minor, [major, minor])).toBeNull();
  });

  it('counts an Open take all on the melody against later takes with a key part', () => {
    const all = take('a', 1, report({ style: 'open', melodyShare: 1, freestyle: freestyle(0, 0) }));
    const later = take('b', 2, report({ style: 'open', melodyShare: 0.5, freestyle: freestyle(80, 20) }));
    expect(starMeasure(all.report!)).toMatchObject({ value: 1, chance: 0 });
    expect(starMeasure(later.report!)?.value).toBeCloseTo(0.9);
    expect(personalBest(later, [all, later])).toBeNull();
    expect(personalBest(all, [all, later])).toBeNull();
  });

  it('ignores takes saved later than the one asked about', () => {
    const a = take('a', 1, report({ inTuneRate: 0.6 }));
    const b = take('b', 2, report({ inTuneRate: 0.9 }));
    expect(personalBest(a, [a, b])).toBeNull();
  });
});

describe('takes judged against the nearest semitone', () => {
  const chromatic = take('c', 3, voiceOnly('chromatic', 1));

  it('add no song stars and do not choose the song measure', () => {
    expect(songStarsBySong([chromatic])).toEqual({});
    expect(starsBySong([chromatic])).toEqual({});
    const keyed = take('k', 1, voiceOnly('estimated_key', 0.95));
    expect(songStarsBySong([keyed, chromatic]).h1).toEqual({ stars: 1, measure: 'within50' });
    const strict = take('s', 2, report({ inTuneRate: 0.8 }));
    expect(songStarsBySong([strict, chromatic]).h1).toEqual({ stars: 2, measure: 'inTune' });
  });

  it('are never a personal best nor an earlier best to beat', () => {
    const keyed = take('k', 1, voiceOnly('estimated_key', 0.95));
    expect(personalBest(chromatic, [keyed, chromatic])).toBeNull();
    const later = take('l', 4, voiceOnly('estimated_key', 0.98));
    expect(personalBest(later, [chromatic, later])).toBeNull();
    expect(personalBest(later, [keyed, chromatic, later])).toEqual({ measure: 'within50', nowPercent: 98, wasPercent: 95 });
  });
});

describe('song stars within the latest measure', () => {
  it('shows the Strict stars and measure after an Open 92 % take then a Strict 50 % take', () => {
    const open = report({ style: 'open', freestyle: freestyle(92, 8) });
    const strict = report({ inTuneRate: 0.5 });
    const takes = [take('a', 1, open), take('b', 2, strict)];
    expect(songStarsBySong(takes).h1).toEqual({ stars: 0, measure: 'inTune' });
    expect(bestStars(takes, 'h1')).toBe(0);
    expect(starsBySong(takes).h1).toBe(0);
  });
});
