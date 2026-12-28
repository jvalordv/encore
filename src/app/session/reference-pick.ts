/**
 * Borrowing another Library song's melody for the song in use. The singer's
 * choice is remembered per song (src/app/ui-choices.ts) and lined up by the
 * service (session/align.ts) as soon as it can be: at once when the service
 * holds the song and has finished separating it and reading it; otherwise
 * after that. A video the app has not taken over is first taken over from a
 * recording the service already holds, or the recording of its sound is armed
 * (session/song-reference.ts), and the match runs when that recording has
 * been uploaded and prepared. A choice left unfinished (a cancelled or failed
 * recording, the service away, a reload) stays, and is taken up again the next
 * time the song is in use. Owned by the Song reference controller. The words
 * are pure (src/app/reference-pick.ts).
 */
import type { KaraokeState } from '../karaoke';
import { recordPlanNote } from '../reference-pick';
import type { AppState } from '../state';
import { withOriginal } from '../ui-choices';
import type { OriginalChoice } from '../ui-choices';
import type { SessionCore } from './core';

/** What the controller needs of the Song reference card's own controller. */
export interface ReferenceCard {
  /** Takes over a held recording of the video, or arms recording one. */
  getMelody(): Promise<void>;
  /** Takes back an armed recording. */
  disarm(): void;
  /** Records whether the service holds the song in use. */
  setHeld(held: boolean): void;
}

/** The parts of the state that can move a choice on. */
const WATCHED: ReadonlyArray<keyof AppState> = [
  'song',
  'prepare',
  'karaoke',
  'reference',
  'align',
  'songRef',
  'library',
  'ui',
];

/**
 * True while the service is still on the backing notes, which come after the
 * melody: fetching the borrowed melody would end the wait for them.
 */
function backingUnderWay({ phase, steps }: KaraokeState): boolean {
  const backing = steps?.backing?.state;
  const melody = steps?.reference.state;
  return (
    phase === 'ready' &&
    (backing === 'queued' || backing === 'running') &&
    (melody === 'done' || melody === 'skipped')
  );
}

/** Takes the remembered choice of the song in use as far as it can go. */
export class ReferencePickController {
  // The song the flags below are about.
  private seen: string | null = null;
  // Its choice is to be lined up as soon as the service is ready for it.
  private due = false;
  // Its choice is still to be taken up for a video not yet taken over.
  private resume = false;
  // The original of the match this controller started and has not seen end.
  private running: string | null = null;
  // The armed recording is one this choice asked for.
  private armedHere = false;
  private queued = false;

  constructor(
    private readonly core: SessionCore,
    private readonly card: ReferenceCard,
  ) {
    core.store.subscribe((state, changed) => {
      // The same video loaded again is a fresh start, though its id is not new.
      if (changed.has('prepare') && state.prepare.phase === 'none') this.seen = null;
      if (WATCHED.some((key) => changed.has(key))) this.schedule();
    });
  }

  /**
   * Borrows `originalId`'s melody for the song in use, and remembers it. A
   * song the Library does not list with a melody is only asked for, now: the
   * service says what is wrong with it, and there is nothing to take up later.
   */
  async choose(originalId: string): Promise<void> {
    const { store, ui, stems } = this.core;
    const hash = store.state.song?.hash;
    if (!hash || originalId === hash) return;
    if (this.titleOf(originalId) === undefined) return this.core.align.useSong(originalId);
    this.sync();
    this.due = true;
    this.resume = false;
    this.running = null;
    ui.set({ originals: withOriginal(ui.get().originals, { song: hash, original: originalId, refused: false }) });
    // An earlier pair's reason must not be read as this one's.
    this.core.align.reset();
    if (stems.songHash() === hash) this.lineUp();
    else if (this.core.songs.embed) await this.takeUp(true);
    else stems.checkService();
  }

  /** Drops the choice of the song in use and whatever it had set going. */
  forget(): void {
    const { store, ui, align } = this.core;
    const hash = store.state.song?.hash;
    ui.set({ originals: ui.get().originals.filter((choice) => choice.song !== hash) });
    this.drop();
    align.reset();
  }

  private drop(): void {
    this.due = false;
    this.resume = false;
    this.running = null;
    if (this.armedHere && this.core.store.state.songRef.armed) this.card.disarm();
    this.armedHere = false;
  }

  private choiceFor(hash: string | null): OriginalChoice | undefined {
    return this.core.ui.get().originals.find((choice) => choice.song === hash);
  }

  // Undefined for a song that is not in the Library with a melody, which also
  // covers a Library not yet read.
  private titleOf(originalId: string): string | undefined {
    return this.core.store.state.library.entries.find((e) => e.id === originalId && e.melody)?.title;
  }

  // Waits for the whole change to land: a song is announced before the stems of
  // the one before it are cleared.
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    setTimeout(() => {
      this.queued = false;
      this.evaluate();
    }, 0);
  }

  /** Starts afresh when another song is in use. */
  private sync(): void {
    const hash = this.core.store.state.song?.hash ?? null;
    if (hash === this.seen) return;
    this.seen = hash;
    this.running = null;
    this.armedHere = false;
    const choice = this.choiceFor(hash);
    // A pair the service refused is not asked for again without a press.
    this.due = choice !== undefined && !choice.refused;
    this.resume = choice !== undefined;
  }

  private evaluate(): void {
    this.sync();
    const { store, stems, songs } = this.core;
    const held = this.seen !== null && stems.songHash() === this.seen;
    this.card.setHeld(held);
    if (!store.state.songRef.armed) this.armedHere = false;
    const choice = this.choiceFor(this.seen);
    if (!choice) {
      // Reset all, an import or the original leaving the Library took it.
      if (this.due || this.resume || this.armedHere) this.drop();
      return;
    }
    this.noteOutcome(choice);
    if (this.titleOf(choice.original) === undefined) return;
    const { phase } = store.state.prepare;
    if (this.resume && songs.embed && !held && (phase === 'ready' || phase === 'failed')) {
      this.resume = false;
      void this.takeUp(false);
    }
    this.lineUp();
  }

  /** Remembers a refusal, so a reload does not ask the same pair again. */
  private noteOutcome(choice: OriginalChoice): void {
    const { phase } = this.core.store.state.align;
    if (this.running !== choice.original || phase === 'working' || phase === 'idle') return;
    this.running = null;
    if (phase !== 'refused') return;
    const { ui } = this.core;
    ui.set({ originals: withOriginal(ui.get().originals, { ...choice, refused: true }) });
  }

  /**
   * For a video the app has not taken over: takes over the recording the
   * service holds, or arms one. `asked` is true for a press of the button, not
   * for a choice taken up again by itself.
   */
  private async takeUp(asked: boolean): Promise<void> {
    const { store, prepare } = this.core;
    const hash = this.seen;
    const choice = this.choiceFor(hash);
    if (!choice) return;
    const { phase } = store.state.prepare;
    if (phase !== 'ready' && phase !== 'failed') {
      // Taken up once the service answers.
      this.resume = true;
      if (phase === 'unavailable') prepare.checkService();
      return;
    }
    // A refused pair brings back what the service holds and records nothing.
    if (!asked && choice.refused) {
      await prepare.adoptIfHeld();
      return;
    }
    const wasArmed = store.state.songRef.armed;
    await this.card.getMelody();
    if (store.state.song?.hash !== hash || !store.state.songRef.armed) return;
    const chosen = this.choiceFor(hash);
    if (!chosen) {
      // Forgotten while the service was being asked.
      if (!wasArmed) this.card.disarm();
      return;
    }
    this.armedHere = this.armedHere || !wasArmed;
    const title = this.titleOf(chosen.original);
    if (title !== undefined) store.setStatus(recordPlanNote(title));
  }

  /** Asks the service for the match, once the song's steps have settled. */
  private lineUp(): void {
    const { store, stems, align } = this.core;
    const hash = this.seen;
    const choice = this.choiceFor(hash);
    if (!this.due || !choice || this.titleOf(choice.original) === undefined) return;
    const { song, reference, karaoke } = store.state;
    if (song?.hash !== hash || stems.songHash() !== hash) return;
    // 'none' until the service has read the melody or found there is none.
    if (reference.phase === 'none' || backingUnderWay(karaoke)) return;
    this.due = false;
    if (reference.phase === 'ready' && reference.alignedFrom === choice.original) return;
    this.running = choice.original;
    void align.useSong(choice.original);
  }
}
