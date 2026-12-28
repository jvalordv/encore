/**
 * "Record a song": the pure half. The singer records a song's sound (another
 * tab, everything the computer plays, or a microphone or line input) as a song
 * of their own to practise against; this file holds the slice the panel draws
 * (panels/record-song.ts), the sources and their words, why a recording may not
 * start, and the title and file name a typed name gives.
 * session/record-song.ts does the recording and hands the result to the ingest
 * queue. Nothing here judges a singer: the level meter only shows that sound is
 * arriving, and when it is too loud to record cleanly.
 */

/** Where a recording's sound comes from. */
export type RecordSource = 'tab' | 'screen' | 'mic';

/** The sources in the order they are offered; the first is the default. */
export const RECORD_SOURCE_IDS: readonly RecordSource[] = ['tab', 'screen', 'mic'];

/** Where the recorder stands. 'starting' covers opening the source. */
export type RecordPhase = 'idle' | 'starting' | 'recording' | 'stopping';

/** A finished recording still held in memory: being saved, or not saved yet. */
export interface HeldRecording {
  id: number;
  title: string;
  phase: 'saving' | 'unsaved';
  /** Why it was not saved, in plain words; '' while saving. */
  reason: string;
}

/** What the panel is told about the recorder. */
export interface RecordSongState {
  /** Whether the small recorder is showing. */
  open: boolean;
  phase: RecordPhase;
  /** Length of the recording so far, seconds. */
  elapsedS: number;
  /** How loud the source is now, 0 to 1. */
  level: number;
  /** The sound has been at full scale lately. */
  clipping: boolean;
  /** The service did not answer when last asked, so nothing can be analysed. */
  serviceDown: boolean;
  /** The one line about what happened or what to do; '' for none. */
  note: string;
  noteKind: 'info' | 'warn';
  held: HeldRecording[];
}

/** The recorder before anything is asked of it. */
export function initialRecordSong(): RecordSongState {
  return {
    open: false,
    phase: 'idle',
    elapsedS: 0,
    level: 0,
    clipping: false,
    serviceDown: false,
    note: '',
    noteKind: 'info',
    held: [],
  };
}

/** True from the press of the start button until the recording has been taken. */
export function isRecordingSong(state: RecordSongState): boolean {
  return state.phase !== 'idle';
}

/** True while leaving the page would lose a recording. */
export function holdsRecording(state: RecordSongState): boolean {
  return state.phase === 'recording' || state.phase === 'stopping' || state.held.length > 0;
}

/** What is said about one source. */
export interface SourceWords {
  /** Its name in the "Record from" list. */
  label: string;
  /** The one thing the singer has to get right, shown when it is picked. */
  hint: string;
  /** The start button's label and hover help. */
  start: string;
  startHelp: string;
  /** Said when the source gave no sound to record at all. */
  noSound: string;
  /** Said when only silence was recorded. */
  nothingHeard: string;
  /** Said when this browser cannot use the source. */
  unsupported: string;
}

const SILENT = 'Only silence was recorded, so nothing was saved.';

/** The words for each source. */
export const RECORD_SOURCES: Readonly<Record<RecordSource, SourceWords>> = {
  tab: {
    label: 'Another tab',
    hint: "Play the song in the other tab, then share that tab with 'Share tab audio' on.",
    start: 'Choose a tab and record',
    startHelp: 'Pick the tab that plays the song, with its audio shared',
    noSound: "No sound came with the share. Choose the tab again with 'Share tab audio' on.",
    nothingHeard: `${SILENT} Play the song in the shared tab, with 'Share tab audio' on.`,
    unsupported: "This browser cannot record another tab's sound. Chrome or Edge on a computer can.",
  },
  screen: {
    label: "This computer's sound",
    hint: "Choose Entire screen and turn on 'Also share system audio' (Windows, in Chrome or Edge).",
    start: "Share the screen's sound and record",
    startHelp: 'Share the whole screen with its sound; the picture is not kept',
    noSound:
      "No sound came with the share. Choose Entire screen and turn on 'Also share system audio' (Windows, in Chrome or Edge).",
    nothingHeard: `${SILENT} Play the song on this computer, with 'Also share system audio' on.`,
    unsupported: "This browser cannot record this computer's sound. Chrome or Edge on Windows can.",
  },
  mic: {
    label: 'Microphone or line input',
    hint: 'Pick the input and play the song. Through speakers a mic also picks up the room, so the melody is read less exactly.',
    start: 'Record',
    startHelp: 'Record what the picked input hears',
    noSound: 'That microphone was not found. It may be unplugged; pick another input.',
    nothingHeard: `${SILENT} Check the picked input, then play the song.`,
    unsupported: 'This browser cannot capture a microphone here. Use a current Chrome or Edge on localhost or https.',
  },
};

/**
 * The inputs to try for a recording, best first: the picked one, the one the
 * singer sings into, the system default (null).
 */
export function recordInputs(picked: string | null, singing: string | null): Array<string | null> {
  // A null choice means "nothing picked", so it must not jump the queue.
  const named = [picked, singing].filter((id): id is string => id !== null);
  return [...new Set([...named, null])];
}

export const NAME_NEEDED = 'Give the recording a name first.';
export const SERVICE_DOWN =
  'The service is not running, so the song cannot be analysed until it does. You can still record it, then save the WAV or try again.';
export const TOO_LOUD = 'Too loud: turn the source down';
export const STILL_PROCESSED =
  'The browser kept voice processing on for this input. Closing the singing mic first may help.';
export const SHARE_CANCELLED = 'The share was cancelled, so nothing was recorded.';
export const CANCELLED = 'Recording cancelled. Nothing was saved.';
/** Said to whatever else wants to run while a song is being recorded. */
export const RECORDING_SONG_BUSY = 'A song is being recorded. Stop or cancel that first.';

/** What else is going on in the app. */
export interface Busy {
  /** A take is being recorded, or is starting. */
  take: boolean;
  calibrating: boolean;
  micCheck: boolean;
  /** The recording of a linked video's sound is under way. */
  capture: boolean;
}

/** Why a song recording may not start now, or null. */
export function startRefusal(busy: Busy): string | null {
  if (busy.take) return 'Stop your take first, then record the song.';
  if (busy.calibrating) return 'Wait for calibration to finish, then record the song.';
  if (busy.micCheck) return 'Finish or cancel the Mic check first, then record the song.';
  if (busy.capture) return "Encore is already recording the video's sound. Wait for that to finish.";
  return null;
}

/** Longest title kept, characters; a file name has to fit beside its ending. */
const MAX_TITLE = 100;
/** Characters some system will not take in a file name, control codes too. */
const UNSAFE = /[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu;
/** Names Windows keeps for devices, with or without an ending. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

/**
 * The typed name as a title that is also safe as a file name; '' when nothing
 * usable is left. The Library shows the same words, so the row, the file and a
 * reopened song agree.
 */
export function recordingTitle(name: string): string {
  const cleaned = name.replace(UNSAFE, ' ').replace(/\s+/g, ' ');
  // Cut by whole characters, so an emoji is never halved.
  const cut = Array.from(cleaned.trim()).slice(0, MAX_TITLE).join('');
  // A leading dot hides a file and a trailing one is dropped by Windows.
  const title = cut.replace(/^[.\s]+|[.\s]+$/g, '');
  return RESERVED.test(title) ? `Song ${title}` : title;
}

/** The WAV's file name for a title from recordingTitle. */
export function recordingFileName(title: string): string {
  return `${title}.wav`;
}
