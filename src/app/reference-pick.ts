/**
 * Choosing a Library song as the reference of the song in use, apart from the
 * page and the Session: which songs can be picked (any with a melody, but the
 * one being sung) and what the Song reference card says about the choice.
 * The card (src/app/song-reference.ts) includes this view; the Session's
 * controller (session/reference-pick.ts) has the service line the melody up.
 * Pure, so it is tested without a page. Nothing here judges the singer: it is
 * shown in karaoke mode too.
 */
import type { AlignState } from './align';
import { isCapturing } from './capture';
import type { CaptureState } from './capture';
import type { KaraokeState } from './karaoke';
import type { LibraryEntry } from './library';
import type { PreparePhase } from './prepare';
import type { OriginalChoice } from './ui-choices';

/** The picker's label while the song has no borrowed melody. */
export const PICK_LABEL = "Use another song's melody";
/** The picker's label once it has one. */
export const CHANGE_LABEL = "Change to another song's melody";
/** The picker's button. */
export const USE_LABEL = 'Use its melody';
/** The button that drops a choice not yet lined up. */
export const FORGET_LABEL = 'Forget this choice';
/** The picker's empty first option. */
export const PICK_PLACEHOLDER = 'Choose a song';
/** Said in place of the picker when no other song has a melody. */
export const NO_ORIGINALS_NOTE = 'Drop or record the original song first, then pick it here.';
/** The hover help of the picker and its button. */
export const PICK_HELP =
  'Pick the original of this track from your songs. Its melody is lined up with ' +
  'this track, so learning mode can score it.';

/** A song the picker offers. */
export interface OriginalOption {
  id: string;
  title: string;
}

/** The songs with a melody of their own to borrow, by title. */
export function originalOptions(entries: readonly LibraryEntry[], songId: string | null): OriginalOption[] {
  return entries
    .filter((entry) => entry.melody && entry.id !== songId)
    .map(({ id, title }) => ({ id, title }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

/** What will happen once a choice is made and the song's sound is not held. */
export function recordPlanNote(title: string): string {
  return `Encore will record this track while you sing your first take, then line up ${title}'s melody.`;
}

/** What the picker is described from. */
export interface PickerInput {
  /** The song in use; null when there is none. */
  songId: string | null;
  entries: readonly LibraryEntry[];
  choices: readonly OriginalChoice[];
  /** True when the service holds the song in use. */
  held: boolean;
  /** True when the next Play or Record press records the song's sound. */
  armed: boolean;
  capture: CaptureState;
  prepare: PreparePhase;
  karaoke: Pick<KaraokeState, 'phase' | 'message'>;
  align: AlignState;
  /** The song the melody in use was borrowed from, or null. */
  alignedFrom: string | null;
}

/** What the panel draws for the picker. */
export interface PickerView {
  label: string;
  options: OriginalOption[];
  /** Said when there is nothing to pick; '' otherwise. */
  empty: string;
  /** The remembered choice when it can still be picked; '' otherwise. */
  chosen: string;
  /** Picking these again would do nothing, so the button is off for them. */
  inUse: string[];
  /** What will happen to a choice once the song is recorded; '' unless armed. */
  plan: string;
  /** Where a choice not yet lined up stands; '' when said elsewhere. */
  note: string;
  /** Whether there is a choice not yet lined up to drop. */
  forget: boolean;
}

/** Why a choice that is not lined up is still waiting, in one line. */
function waitingNote(input: PickerInput, title: string, refused: boolean): string {
  const { prepare, karaoke, held } = input;
  // The card's own note says how a match is going and why it failed.
  if (input.align.phase === 'working' || input.align.phase === 'refused' || input.align.phase === 'failed') return '';
  if (isCapturing(input.capture) || input.capture.phase === 'preparing') {
    return `Encore lines up ${title}'s melody after this recording.`;
  }
  if (refused) return `${title}'s arrangement differed too much from this track. Pick another song, or try again.`;
  if (prepare === 'unavailable' || karaoke.phase === 'unavailable') {
    return `The service is not running, so ${title}'s melody is not lined up yet. Your choice is kept.`;
  }
  if (held && karaoke.phase === 'failed') {
    return `Encore could not prepare this track, so ${title}'s melody is not lined up: ${karaoke.message}`;
  }
  if (held || prepare === 'checking' || prepare === 'preparing' || prepare === 'loading' || prepare === 'waiting') {
    return `Encore will line up ${title}'s melody once this track is prepared.`;
  }
  return `${title}'s melody is not lined up yet. Press ${USE_LABEL} to try again.`;
}

/** The picker for the states of the page. */
export function describePicker(input: PickerInput): PickerView {
  const options = originalOptions(input.entries, input.songId);
  const choice = input.choices.find((c) => c.song === input.songId);
  const chosen = options.find((o) => o.id === choice?.original);
  const pending = chosen !== undefined && chosen.id !== input.alignedFrom;
  const plan = pending && input.armed ? recordPlanNote(chosen.title) : '';
  const underWay = input.armed || isCapturing(input.capture) || input.align.phase === 'working';
  const inUse = [input.alignedFrom, underWay ? (chosen?.id ?? null) : null].filter((id): id is string => id !== null);
  return {
    label: input.alignedFrom ? CHANGE_LABEL : PICK_LABEL,
    options,
    empty: options.length === 0 ? NO_ORIGINALS_NOTE : '',
    chosen: chosen?.id ?? '',
    inUse,
    plan,
    note: pending && plan === '' ? waitingNote(input, chosen.title, choice?.refused === true) : '',
    forget: pending,
  };
}
