/**
 * Tests for the words around borrowing another song's melody
 * (src/app/reference-pick.ts) and how the Song reference card includes them:
 * which songs are on offer, what is said while a choice waits, and the card
 * for a file song the service holds, which has none of the video's words.
 */
import { describe, expect, it } from 'vitest';
import { initialAlign } from '../src/app/align';
import { initialCapture } from '../src/app/capture';
import { initialKaraoke } from '../src/app/karaoke';
import { initialKey } from '../src/app/key-state';
import type { LibraryEntry } from '../src/app/library';
import { initialPrepare } from '../src/app/prepare';
import { initialReference } from '../src/app/reference';
import type { ReferenceState } from '../src/app/reference';
import {
  CHANGE_LABEL,
  describePicker,
  NO_ORIGINALS_NOTE,
  originalOptions,
  PICK_LABEL,
  recordPlanNote,
} from '../src/app/reference-pick';
import type { PickerInput } from '../src/app/reference-pick';
import { ARMED_HINT, describeSongReference, KARAOKE_HINT, initialSongRef } from '../src/app/song-reference';
import type { SongRefInput } from '../src/app/song-reference';

function entry(id: string, title: string, melody = true): LibraryEntry {
  return {
    id,
    source: 'file',
    title,
    videoId: null,
    fileName: null,
    durationS: 10,
    addedAt: 0,
    lastPlayedAt: null,
    stems: true,
    melody,
    key: true,
    favorite: false,
    order: 0,
  };
}

const LIBRARY = [entry('b', 'Bravo'), entry('a', 'alpha'), entry('quiet', 'No melody', false), entry('me', 'Me')];
const CHOICE = [{ song: 'me', original: 'b', refused: false }];

function picker(over: Partial<PickerInput> = {}) {
  return describePicker({
    songId: 'me',
    entries: LIBRARY,
    choices: [],
    held: false,
    armed: false,
    capture: initialCapture(),
    prepare: 'ready',
    karaoke: initialKaraoke(),
    align: initialAlign(),
    alignedFrom: null,
    ...over,
  });
}

function card(over: Partial<SongRefInput> = {}) {
  return describeSongReference({
    prepare: { ...initialPrepare(), phase: 'ready' },
    capture: initialCapture(),
    reference: initialReference(),
    key: initialKey(),
    align: initialAlign(),
    mode: 'karaoke',
    autoReference: false,
    songRef: initialSongRef(),
    titleKaraoke: false,
    takes: [],
    captureSupported: true,
    songId: 'me',
    library: LIBRARY,
    originals: [],
    karaoke: initialKaraoke(),
    ...over,
  });
}

const borrowed = (from: string): ReferenceState => ({ phase: 'ready', notes: 4, message: '', alignedFrom: from });

describe('the songs on offer', () => {
  it('are those with a melody, by title, without the song in use', () => {
    expect(originalOptions(LIBRARY, 'me')).toEqual([
      { id: 'a', title: 'alpha' },
      { id: 'b', title: 'Bravo' },
    ]);
  });

  it('says to drop or record the original when there is none', () => {
    const view = picker({ entries: [entry('me', 'Me')] });
    expect(view.options).toEqual([]);
    expect(view.empty).toBe(NO_ORIGINALS_NOTE);
  });
});

describe('the picker', () => {
  it('shows the remembered choice, and forgets it quietly once it has left the Library', () => {
    expect(picker({ choices: CHOICE })).toMatchObject({ label: PICK_LABEL, chosen: 'b', forget: true });
    const gone = picker({ choices: [{ song: 'me', original: 'gone', refused: false }] });
    expect(gone).toMatchObject({ chosen: '', note: '', plan: '', forget: false });
  });

  it('says what the recording is for while it is armed', () => {
    const view = picker({ choices: CHOICE, armed: true });
    expect(view.plan).toBe(
      "Encore will record this track while you sing your first take, then line up Bravo's melody.",
    );
    expect(view.note).toBe('');
    expect(view.inUse).toEqual(['b']);
  });

  it('keeps the choice and says where it stands, whichever way it is held up', () => {
    const note = (over: Partial<PickerInput>): string => picker({ choices: CHOICE, ...over }).note;
    expect(note({ held: true })).toMatch(/once this track is prepared/);
    expect(note({ prepare: 'unavailable' })).toMatch(/service is not running.*choice is kept/);
    expect(note({ capture: { ...initialCapture(), phase: 'capturing' } })).toMatch(/after this recording/);
    expect(note({ capture: { ...initialCapture(), phase: 'failed' } })).toMatch(/to try again/);
    expect(note({ held: true, karaoke: { ...initialKaraoke(), phase: 'failed', message: 'Boom.' } })).toMatch(/Boom\./);
    expect(note({ choices: [{ song: 'me', original: 'b', refused: true }] })).toMatch(/differed too much/);
    // The card's own note carries a match under way and why one failed.
    for (const phase of ['working', 'refused', 'failed'] as const) {
      expect(note({ align: { ...initialAlign(), phase } })).toBe('');
    }
  });

  it('offers a change once a melody is borrowed, and nothing for the one in use', () => {
    const view = picker({ choices: CHOICE, alignedFrom: 'b' });
    expect(view).toMatchObject({ label: CHANGE_LABEL, chosen: 'b', inUse: ['b'], note: '', forget: false });
  });
});

describe('the Song reference card with a picker', () => {
  it('names the original by its Library title, else as the original', () => {
    expect(card({ reference: borrowed('a') }).melody).toBe('Melody: from alpha (aligned)');
    expect(card({ reference: borrowed('elsewhere') }).melody).toBe('Melody: from the original (aligned)');
  });

  it('replaces the recording note with the plan, keeping what to press', () => {
    const view = card({ originals: CHOICE, songRef: { armed: true, declined: false } });
    expect(view.note).toBe(recordPlanNote('Bravo'));
    expect(view.hint).toBe(ARMED_HINT);
  });

  it('points a karaoke track to the picker', () => {
    expect(card({ titleKaraoke: true }).hint).toBe(KARAOKE_HINT);
    expect(KARAOKE_HINT).toContain(PICK_LABEL);
  });

  it('shows for a file only once the service holds it, with none of the video words or buttons', () => {
    const file = { prepare: initialPrepare() };
    expect(card(file).visible).toBe(false);
    const view = card({
      ...file,
      mode: 'learning',
      autoReference: false,
      songRef: { armed: false, declined: false, held: true },
      reference: { phase: 'ready', notes: 4, message: '' },
      titleKaraoke: true,
    });
    expect(view.visible).toBe(true);
    expect(view.melody).toBe('Melody: from this song');
    expect(view.button.shown).toBe(false);
    expect(view.prompt.shown).toBe(false);
    expect(view.stop.shown).toBe(false);
    const words = [view.melody, view.key, view.meaning, view.note, view.hint, view.picker.note].join(' ');
    expect(words).not.toMatch(/video|tab|record/i);
  });

  it('shows the service reason for a refusal in karaoke mode too', () => {
    const align = { ...initialAlign(), phase: 'refused' as const, message: 'The arrangement differs.' };
    expect(card({ align, originals: CHOICE }).note).toBe('The arrangement differs.');
    expect(card({ align, originals: CHOICE, mode: 'learning' }).note).toBe('The arrangement differs.');
  });
});
