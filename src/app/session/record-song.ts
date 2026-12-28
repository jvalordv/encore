/**
 * "Record a song", the session side. Opens the picked source (another tab,
 * the computer's sound, or an input of the recorder's own), records its sound
 * (audio/sound-recorder.ts), and on Stop, at the length cap or when the source
 * goes away, trims it, encodes a WAV named after the title and hands it to the
 * ingest queue as a background song (session/ingest.ts), so it joins the
 * Library and is analysed without replacing the song in use. Recording does
 * not need the service: the panel says beforehand when it is down. A recording
 * is never dropped on a failure: the WAV stays in memory until the service has
 * analysed it, to be saved to disk or sent again. The singer's mic and its
 * Monitoring setting are untouched.
 */
import { PcmCapture } from '../../audio/capture';
import { MicCapture, MicError } from '../../audio/mic';
import {
  inputSource,
  otherTabSource,
  screenSource,
  SoundRecorder,
  trimSilence,
} from '../../audio/sound-recorder';
import type { SoundSource } from '../../audio/sound-recorder';
import { tabShareSupported } from '../../audio/tab-capture';
import { encodeWavBlob } from '../../audio/wav';
import { ServiceClient } from '../../service/client';
import {
  CANCELLED,
  NAME_NEEDED,
  RECORD_SOURCES,
  recordingFileName,
  recordingTitle,
  recordInputs,
  SHARE_CANCELLED,
  startRefusal,
  STILL_PROCESSED,
} from '../record-song';
import type { HeldRecording, RecordSongState, RecordSource } from '../record-song';
import type { UiChoices } from '../ui-choices';
import { fakeCaptureSource } from './capture-seam';
import type { SessionCore } from './core';
import { messageOf } from './helpers';

/** Longest wait for the audio context to run before recording starts. */
const CONTEXT_START_WAIT_MS = 2000;

/** One recording being made. */
interface Run {
  recorder: SoundRecorder;
  title: string;
  source: RecordSource;
}

/** Records songs, one at a time. */
export class RecordSongController {
  private run: Run | null = null;
  // The WAVs not yet safe with the service, by id.
  private readonly files = new Map<number, File>();
  private nextId = 1;
  // Only the newest health check's answer counts.
  private checks = 0;

  constructor(private readonly core: SessionCore) {}

  private get state(): RecordSongState {
    return this.core.store.state.recordSong;
  }

  private patch(fields: Partial<RecordSongState>): void {
    this.core.store.patch({ recordSong: { ...this.state, ...fields } });
  }

  /** True while a recording is starting, running or being taken. */
  get busy(): boolean {
    return this.run !== null;
  }

  /** Shows the recorder. */
  open(): void {
    if (this.state.open) return;
    this.patch({ open: true });
    this.prepare();
  }

  /** Picks the source or the input to record from, and remembers it. */
  choose(picked: Partial<Pick<UiChoices, 'recordSource' | 'recordInput'>>): void {
    if (this.run) return;
    this.core.ui.set(picked);
    this.patch({ note: '' });
    this.prepare();
  }

  /** What is worth knowing before the start button is pressed. */
  private prepare(): void {
    // The list is read again so that a plugged-in input can be picked.
    if (this.core.ui.get().recordSource === 'mic') void this.core.devices.refreshDevices();
    void this.checkService();
  }

  /** Asks whether the service runs, for the line that says it does not. */
  private async checkService(): Promise<void> {
    const check = ++this.checks;
    const up = await new ServiceClient({ baseUrl: this.core.current.serviceUrl }).health();
    if (check === this.checks) this.patch({ serviceDown: !up });
  }

  /** Hides the recorder; does nothing while it is recording. */
  close(): void {
    if (!this.run && this.state.open) this.patch({ open: false, note: '' });
  }

  private refusal(): string | null {
    const { store, takes, capture, micCheck } = this.core;
    const state = store.state;
    return startRefusal({
      take: state.recording || takes.startingRecord,
      calibrating: state.calibrating || state.duet.calibratingB,
      micCheck: micCheck.active,
      capture: capture.busy,
    });
  }

  /** How to open `source`, or null when this browser cannot. */
  private sourceOf(source: RecordSource): SoundSource | null {
    const context = this.core.parts?.engine.context;
    if (!context || !PcmCapture.isSupported()) return null;
    if (source === 'mic') {
      if (!MicCapture.isSupported()) return null;
      // Read only: the singer's own choice of mic is left as it is.
      return inputSource(recordInputs(this.core.ui.get().recordInput, this.core.current.inputDeviceId));
    }
    const fake = fakeCaptureSource(context as AudioContext);
    if (fake) return fake;
    if (!tabShareSupported()) return null;
    return source === 'screen' ? screenSource : otherTabSource;
  }

  private note(note: string, noteKind: RecordSongState['noteKind'] = 'warn'): void {
    this.patch({ note, noteKind });
  }

  /** Gives up a start or a recording and says why; only for the current run. */
  private async drop(run: Run, note: string, kind: RecordSongState['noteKind'] = 'warn'): Promise<void> {
    if (this.run !== run) return;
    this.run = null;
    this.patch({ phase: 'idle', elapsedS: 0, level: 0, clipping: false, note, noteKind: kind });
    await run.recorder.cancel();
  }

  /**
   * Opens the picked source and records under `name`. Refused, with the reason
   * in the panel, while something else holds the audio.
   */
  async start(name: string): Promise<void> {
    const { parts } = this.core;
    if (!parts || this.run) return;
    const refusal = this.refusal();
    if (refusal !== null) return this.note(refusal);
    const title = recordingTitle(name);
    if (title === '') return this.note(NAME_NEEDED);
    const source = this.core.ui.get().recordSource;
    const words = RECORD_SOURCES[source];
    const open = this.sourceOf(source);
    if (!open) return this.note(words.unsupported);
    const run: Run = { recorder: new SoundRecorder(parts.engine, open), title, source };
    this.run = run;
    this.patch({ phase: 'starting', elapsedS: 0, level: 0, clipping: false, note: '' });
    // Asked while the press is fresh; a context that will not run is waited on
    // below.
    void parts.engine.resume().catch(() => {});
    // Not waited for: recording goes ahead either way, and a share can only be
    // asked for while the press is fresh.
    void this.checkService();
    try {
      const hasAudio = await run.recorder.request();
      if (this.run !== run) return await run.recorder.cancel();
      if (!hasAudio) return await this.drop(run, words.noSound);
      // Device names appear once the browser has given access to one.
      if (source === 'mic') void this.core.devices.refreshDevices();
      await parts.engine.ensureRunning(CONTEXT_START_WAIT_MS);
      if (this.run !== run) return await run.recorder.cancel();
      this.quiet();
      // Set first: the source may already have ended, which stops at once.
      this.patch({ phase: 'recording' });
      if (source === 'mic' && run.recorder.processed) this.note(STILL_PROCESSED);
      await run.recorder.start({
        onProgress: (elapsedS, level, clipping) => {
          if (this.run === run && this.state.phase === 'recording') this.patch({ elapsedS, level, clipping });
        },
        onFull: () => void this.stop(),
        onSourceEnded: () => void this.stop(),
      });
    } catch (error) {
      await this.drop(run, describeSourceFailure(source, error));
    }
  }

  /** Pauses the song and any take playing back, so neither is recorded. */
  private quiet(): void {
    const { store, takes, songs } = this.core;
    if (takes.solo || store.state.playingTakeId !== null) takes.stopTake();
    songs.active?.pause();
  }

  /** Ends the recording and saves what was heard. */
  async stop(): Promise<void> {
    const { run } = this;
    if (!run || this.state.phase !== 'recording') return;
    this.patch({ phase: 'stopping', level: 0, clipping: false });
    let file: File;
    try {
      const { pcm, sampleRate } = await run.recorder.finish();
      const heard = trimSilence(pcm, sampleRate);
      if (!heard) return await this.drop(run, RECORD_SOURCES[run.source].nothingHeard);
      file = new File([encodeWavBlob(heard, sampleRate, 16)], recordingFileName(run.title), {
        type: 'audio/wav',
      });
    } catch (error) {
      return await this.drop(run, `Could not keep the recording: ${messageOf(error)}`);
    }
    this.run = null;
    const id = this.nextId++;
    this.files.set(id, file);
    const held: HeldRecording = { id, title: run.title, phase: 'saving', reason: '' };
    this.patch({ phase: 'idle', elapsedS: 0, note: '', held: [...this.state.held, held] });
    await this.save(id);
  }

  /** Throws away a recording under way; with none, closes the recorder. */
  async cancel(): Promise<void> {
    const { run } = this;
    if (!run) return this.close();
    // Stop was pressed first, and the recording is already being kept.
    if (this.state.phase === 'stopping') return;
    await this.drop(run, CANCELLED, 'info');
  }

  /** The WAV of a recording still held, for "Save WAV"; null once saved. */
  file(id: number): File | null {
    return this.files.get(id) ?? null;
  }

  /** Sends a recording that was not saved to the service again. */
  async retry(id: number): Promise<void> {
    if (this.state.held.find((h) => h.id === id)?.phase !== 'unsaved') return;
    this.setHeld(id, { phase: 'saving', reason: '' });
    await this.save(id);
  }

  private setHeld(id: number, fields: Partial<HeldRecording>): void {
    this.patch({ held: this.state.held.map((h) => (h.id === id ? { ...h, ...fields } : h)) });
  }

  private async save(id: number): Promise<void> {
    const file = this.files.get(id);
    const held = this.state.held.find((h) => h.id === id);
    if (!file || !held) return;
    const outcome = await this.core.ingest.addRecording(file, held.title);
    if (outcome.ok) {
      this.files.delete(id);
      this.patch({
        held: this.state.held.filter((h) => h.id !== id),
        serviceDown: false,
        note: `"${held.title}" is in the Library.`,
        noteKind: 'info',
      });
    } else {
      this.setHeld(id, { phase: 'unsaved', reason: outcome.reason });
      void this.checkService();
      // Brought back into view: the WAV is only in this page.
      this.open();
    }
  }

  /** Lets go of a source that is open; the page is going away. */
  dispose(): void {
    const { run } = this;
    this.run = null;
    void run?.recorder.cancel();
  }
}

/** What went wrong opening or reading the source, in words to act on. */
function describeSourceFailure(source: RecordSource, error: unknown): string {
  // A blocked or missing input already says what to do about it.
  if (error instanceof MicError) return error.message;
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
    return SHARE_CANCELLED;
  }
  const what = source === 'tab' ? 'the tab' : source === 'screen' ? "the computer's sound" : 'the input';
  return `Could not record ${what}: ${messageOf(error)}`;
}
