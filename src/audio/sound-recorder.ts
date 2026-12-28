/**
 * Records a song's sound, for "Record a song", from one of three sources:
 * another browser tab the singer shares, everything the computer plays (a
 * share of the whole screen with system audio), or a microphone or line input.
 * Only the sound is kept. Unlike the capture of an embedded video
 * (tab-capture.ts) there is no video clock, so the blocks from the PCM worklet
 * (capture.ts) are simply appended, up to a length cap, and the silence before
 * the song starts and after it ends is trimmed off. What is recorded is never
 * routed to the speakers: a shared source keeps playing on its own. The pure
 * parts (append, level, clipping, trim) are exported and tested on synthetic
 * signals (test/sound-recorder.test.ts).
 */
import { concatChunks, PcmCapture } from './capture';
import type { AudioEngine } from './engine';
import { buildMicConstraints, classifyMicError } from './mic';

/** The longest recording kept, seconds: about 15 minutes. */
export const MAX_RECORDING_S = 15 * 60;
/** A sample quieter than this (about -60 dBFS) counts as silence when trimming. */
export const SILENCE_PEAK = 1e-3;
/** Kept before the first and after the last sound, so nothing is clipped. */
export const TRIM_MARGIN_S = 0.25;
/** The quietest level the meter shows, dBFS. */
const METER_FLOOR_DB = -60;
/** How often the level and the length are reported, seconds of audio. */
const PROGRESS_S = 0.1;
/** A sample this loud is at full scale (16-bit input tops out just under 1). */
export const CLIP_PEAK = 0.999;
/** Full-scale samples in one block before it counts, so one spike does not. */
export const CLIP_SAMPLES = 3;
/** How long "clipping" stays said after the last clipped block, seconds. */
export const CLIP_HOLD_S = 2;

/** How loud a block is, 0 (silent) to 1 (full scale), on a decibel scale. */
export function levelOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  const db = 10 * Math.log10(sum / samples.length);
  if (!(db > METER_FLOOR_DB)) return 0;
  return Math.min(1, 1 - db / METER_FLOOR_DB);
}

/** True when the block's peaks are at full scale: the source is too hot. */
export function isClipping(samples: Float32Array): boolean {
  let hits = 0;
  for (let i = 0; i < samples.length; i += 1) {
    if (Math.abs(samples[i]) >= CLIP_PEAK) hits += 1;
    if (hits >= CLIP_SAMPLES) return true;
  }
  return false;
}

/** Keeps clipping said long enough to be read, so it does not flicker. */
export class ClipHold {
  private lastS = Number.NEGATIVE_INFINITY;

  /** Takes the block that ends at `atS`; true while clipping is recent. */
  note(samples: Float32Array, atS: number): boolean {
    if (isClipping(samples)) this.lastS = atS;
    return atS - this.lastS < CLIP_HOLD_S;
  }
}

/**
 * The recording without its leading and trailing silence, a small margin kept
 * either side; null when it is empty or silent throughout.
 */
export function trimSilence(
  pcm: Float32Array,
  sampleRate: number,
  marginS: number = TRIM_MARGIN_S,
): Float32Array | null {
  let first = 0;
  while (first < pcm.length && !(Math.abs(pcm[first]) > SILENCE_PEAK)) first += 1;
  if (first === pcm.length) return null;
  let last = pcm.length - 1;
  while (!(Math.abs(pcm[last]) > SILENCE_PEAK)) last -= 1;
  const margin = Math.round(marginS * sampleRate);
  return pcm.subarray(Math.max(0, first - margin), Math.min(pcm.length, last + 1 + margin));
}

/**
 * Blocks appended end to end, up to a cap. The blocks are kept as given, not
 * copied: the capture that hands them over never edits one.
 */
export class RecordingBuffer {
  private readonly chunks: Float32Array[] = [];
  private samples = 0;
  private readonly cap: number;

  constructor(
    readonly sampleRate: number,
    maxSeconds: number = MAX_RECORDING_S,
  ) {
    this.cap = Math.round(maxSeconds * sampleRate);
  }

  /** Adds a block, cut at the cap; true once no more will be kept. */
  append(block: Float32Array): boolean {
    const room = this.cap - this.samples;
    if (room > 0) {
      const kept = block.length > room ? block.slice(0, room) : block;
      this.chunks.push(kept);
      this.samples += kept.length;
    }
    return this.samples >= this.cap;
  }

  /** How long the recording is so far. */
  get seconds(): number {
    return this.samples / this.sampleRate;
  }

  /** Everything appended, as one array. */
  pcm(): Float32Array {
    return concatChunks(this.chunks);
  }
}

/** Opens the stream a recording reads; rejects when it cannot be had. */
export type SoundSource = () => Promise<MediaStream>;

/**
 * The processing that suits speech, off: it would damage music. The shared
 * sound stays audible, so the singer hears the song being recorded.
 */
const SHARED_AUDIO = {
  suppressLocalAudioPlayback: false,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

/** Asks for a share and drops the picture at once; only the sound is kept. */
async function shareSound(options: Record<string, unknown>): Promise<MediaStream> {
  // Several of these members are Chrome's; other browsers ignore what they do
  // not know.
  const shared = await navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions);
  for (const track of shared.getVideoTracks()) {
    track.stop();
    shared.removeTrack(track);
  }
  return shared;
}

/**
 * Asks to share another tab with its audio. This app's own tab is left out of
 * the choice.
 */
export const otherTabSource: SoundSource = () =>
  shareSound({ video: true, audio: SHARED_AUDIO, selfBrowserSurface: 'exclude' });

/**
 * Asks to share the whole screen with what the computer plays. The browser
 * only offers that sound on some systems (Chrome and Edge on Windows).
 */
export const screenSource: SoundSource = () =>
  shareSound({
    video: { displaySurface: 'monitor' },
    audio: SHARED_AUDIO,
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
  });

/**
 * A microphone or line input, with every kind of voice processing off whatever
 * the singing mic uses. `inputs` are tried in order (null is the system
 * default), moving on only past one that is not there. Failures are MicError.
 */
export function inputSource(inputs: ReadonlyArray<string | null>): SoundSource {
  return async () => {
    let missing: unknown;
    for (const deviceId of inputs) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: buildMicConstraints(deviceId, 1, 'headphones'),
        });
      } catch (error) {
        const failure = classifyMicError(error);
        if (failure.code !== 'not-found') throw failure;
        missing = failure;
      }
    }
    throw classifyMicError(missing);
  };
}

/** What a running recording reports. */
export interface SoundRecorderHooks {
  /**
   * The length so far, how loud the last block was and whether the sound has
   * clipped lately, a few times a second.
   */
  onProgress(seconds: number, level: number, clipping: boolean): void;
  /** The length cap was reached. */
  onFull(): void;
  /**
   * The share stopped or the input was unplugged; what was heard is still
   * there.
   */
  onSourceEnded(): void;
}

/** A finished recording, untrimmed. */
export interface SoundRecording {
  pcm: Float32Array;
  sampleRate: number;
}

/** One recording of a source's sound. */
export class SoundRecorder {
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private pcm: PcmCapture | null = null;
  private buffer: RecordingBuffer | null = null;
  private hooks: SoundRecorderHooks | null = null;
  private ended = false;
  private released = false;

  constructor(
    private readonly engine: AudioEngine,
    private readonly sourceOf: SoundSource,
  ) {}

  /**
   * True when the browser kept voice processing on although it was asked to
   * turn it off, as it may for an input that is already open.
   */
  get processed(): boolean {
    const settings = this.stream?.getAudioTracks()[0]?.getSettings?.();
    return Boolean(settings?.echoCancellation || settings?.noiseSuppression || settings?.autoGainControl);
  }

  /**
   * Opens the source. Resolves true when it carries sound, false when it
   * does not (the stream is then let go); rejects when the singer dismisses
   * the dialog, the browser refuses or the input cannot be opened.
   */
  async request(): Promise<boolean> {
    const stream = await this.sourceOf();
    // Cancelled while the dialog was up, or a share with no sound.
    if (this.released || stream.getAudioTracks().length === 0) {
      const hasAudio = stream.getAudioTracks().length > 0;
      for (const track of stream.getTracks()) track.stop();
      return hasAudio;
    }
    this.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => this.sourceEnded());
    }
    return true;
  }

  /** Starts appending what the source sends; needs a successful request(). */
  async start(hooks: SoundRecorderHooks): Promise<void> {
    const { stream } = this;
    if (!stream) throw new Error('SoundRecorder.start() needs request() first.');
    const { context } = this.engine;
    this.hooks = hooks;
    const pcm = new PcmCapture(this.engine);
    await pcm.load();
    if (this.released) return;
    const buffer = new RecordingBuffer(context.sampleRate);
    let reported = 0;
    let full = false;
    const clip = new ClipHold();
    pcm.onChunk((_t, samples) => {
      if (full) return;
      full = buffer.append(samples);
      // Every block is looked at: a peak between two reports still counts.
      const clipping = clip.note(samples, buffer.seconds);
      if (buffer.seconds - reported >= PROGRESS_S || full) {
        reported = buffer.seconds;
        hooks.onProgress(buffer.seconds, levelOf(samples), clipping);
      }
      if (full) hooks.onFull();
    });
    this.buffer = buffer;
    this.pcm = pcm;
    this.source = context.createMediaStreamSource(stream);
    pcm.start(this.source);
    if (this.ended) hooks.onSourceEnded();
  }

  /** Ends the recording and returns everything heard; empty if none was. */
  async finish(): Promise<SoundRecording> {
    await this.pcm?.stop().catch(() => undefined);
    const recording: SoundRecording = {
      pcm: this.buffer?.pcm() ?? new Float32Array(0),
      sampleRate: this.buffer?.sampleRate ?? this.engine.context.sampleRate,
    };
    this.release();
    return recording;
  }

  /** Ends the recording and drops it. Safe at any point, and to repeat. */
  async cancel(): Promise<void> {
    this.released = true;
    await this.pcm?.stop().catch(() => undefined);
    this.release();
  }

  private sourceEnded(): void {
    this.ended = true;
    // Before start() there is nothing to end; start() checks the flag.
    if (this.pcm) this.hooks?.onSourceEnded();
  }

  private release(): void {
    this.released = true;
    try {
      this.source?.disconnect();
    } catch {
      // Already disconnected, which is the state wanted.
    }
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.source = null;
    this.stream = null;
    this.pcm = null;
    this.buffer = null;
  }
}
