/**
 * The pure parts of "Record a song" on synthetic signals: appending blocks up
 * to the cap, the level the meter shows, when the sound counts as clipping,
 * trimming the silence at both ends (src/audio/sound-recorder.ts), and the
 * sources, titles, file names, refusals and state of src/app/record-song.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  holdsRecording,
  initialRecordSong,
  isRecordingSong,
  recordingFileName,
  recordingTitle,
  recordInputs,
  startRefusal,
} from '../src/app/record-song';
import {
  CLIP_HOLD_S,
  CLIP_SAMPLES,
  ClipHold,
  isClipping,
  levelOf,
  MAX_RECORDING_S,
  RecordingBuffer,
  SILENCE_PEAK,
  trimSilence,
} from '../src/audio/sound-recorder';

const RATE = 1000;

/** `seconds` of a 100 Hz sine at `peak`. */
function tone(seconds: number, peak = 0.5): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i += 1) out[i] = peak * Math.sin((2 * Math.PI * 100 * i) / RATE + 0.5);
  return out;
}

function joined(...parts: Float32Array[]): Float32Array {
  const buffer = new RecordingBuffer(RATE);
  for (const part of parts) buffer.append(part);
  return buffer.pcm();
}

describe('RecordingBuffer', () => {
  it('appends blocks end to end and counts their length', () => {
    const buffer = new RecordingBuffer(RATE);
    expect(buffer.append(tone(0.5))).toBe(false);
    expect(buffer.append(tone(0.25, 0.1))).toBe(false);
    expect(buffer.seconds).toBeCloseTo(0.75, 6);
    const pcm = buffer.pcm();
    expect(pcm.length).toBe(750);
    expect(pcm[500]).toBeCloseTo(0.1 * Math.sin(0.5), 6);
  });

  it('cuts at the cap and keeps nothing after it', () => {
    const buffer = new RecordingBuffer(RATE, 1);
    expect(buffer.append(tone(0.75))).toBe(false);
    expect(buffer.append(tone(0.75))).toBe(true);
    expect(buffer.append(tone(0.75))).toBe(true);
    expect(buffer.pcm().length).toBe(1000);
    expect(buffer.seconds).toBe(1);
  });

  it('caps at about fifteen minutes unless told otherwise', () => {
    expect(MAX_RECORDING_S).toBe(900);
  });
});

describe('levelOf', () => {
  it('is 0 for silence and nothing, 1 for full scale, and rises with loudness', () => {
    expect(levelOf(new Float32Array(100))).toBe(0);
    expect(levelOf(new Float32Array(0))).toBe(0);
    expect(levelOf(new Float32Array(100).fill(1))).toBe(1);
    // A tenth of full scale is -20 dB: two thirds of the way up a 60 dB meter.
    expect(levelOf(new Float32Array(100).fill(0.1))).toBeCloseTo(2 / 3, 5);
    expect(levelOf(tone(0.1, 0.5))).toBeGreaterThan(levelOf(tone(0.1, 0.05)));
  });
});

describe('clipping', () => {
  it('is peaks at full scale, not merely loud sound', () => {
    expect(isClipping(new Float32Array(0))).toBe(false);
    expect(isClipping(tone(0.1, 0.98))).toBe(false);
    // Driven past full scale and cut flat, both ways up.
    expect(isClipping(tone(0.1, 1.6).map((s) => Math.max(-1, Math.min(1, s))))).toBe(true);
    expect(isClipping(new Float32Array(10).fill(-1))).toBe(true);
    // 16-bit input tops out just under 1.
    expect(isClipping(new Float32Array(10).fill(32767 / 32768))).toBe(true);
  });

  it('does not count a lone spike', () => {
    const block = new Float32Array(100);
    for (let i = 0; i < CLIP_SAMPLES - 1; i += 1) block[i * 10] = 1;
    expect(isClipping(block)).toBe(false);
    block[99] = 1;
    expect(isClipping(block)).toBe(true);
  });

  it('is said for a while after the last clipped block, then dropped', () => {
    const hold = new ClipHold();
    const quiet = tone(0.1, 0.2);
    expect(hold.note(quiet, 1)).toBe(false);
    expect(hold.note(new Float32Array(10).fill(1), 2)).toBe(true);
    expect(hold.note(quiet, 2 + CLIP_HOLD_S / 2)).toBe(true);
    expect(hold.note(quiet, 2 + CLIP_HOLD_S)).toBe(false);
  });
});

describe('recordInputs', () => {
  it('tries the picked input, then the singing mic, then the default, each once', () => {
    expect(recordInputs('line', 'mic')).toEqual(['line', 'mic', null]);
    expect(recordInputs(null, 'mic')).toEqual(['mic', null]);
    expect(recordInputs('mic', 'mic')).toEqual(['mic', null]);
    expect(recordInputs(null, null)).toEqual([null]);
  });
});

describe('trimSilence', () => {
  it('drops the silence at both ends, keeping the margin', () => {
    const pcm = joined(new Float32Array(2000), tone(1), new Float32Array(3000));
    const kept = trimSilence(pcm, RATE, 0.1)!;
    expect(kept.length).toBe(1200);
    expect(kept[99]).toBe(0);
    expect(kept[100]).toBeCloseTo(0.5 * Math.sin(0.5), 6);
  });

  it('keeps a quiet stretch in the middle', () => {
    const pcm = joined(tone(0.5), new Float32Array(1000), tone(0.5));
    expect(trimSilence(pcm, RATE, 0.1)!.length).toBe(2000);
  });

  it('keeps the margin only as far as there is recording', () => {
    expect(trimSilence(tone(1), RATE, 0.5)!.length).toBe(1000);
  });

  it('is null for an empty, silent or barely-there recording', () => {
    expect(trimSilence(new Float32Array(0), RATE)).toBeNull();
    expect(trimSilence(new Float32Array(5000), RATE)).toBeNull();
    expect(trimSilence(tone(1, SILENCE_PEAK / 2), RATE)).toBeNull();
  });
});

describe('recordingTitle', () => {
  it.each([
    ['  Hey   Jude ', 'Hey Jude'],
    ['AC/DC: Live?', 'AC DC Live'],
    ['..\\..\\etc\npasswd', 'etc passwd'],
    ['a<b>c|d*e"f', 'a b c d e f'],
    ['CON', 'Song CON'],
    ['com1.mix', 'Song com1.mix'],
    ['Trailing dot.', 'Trailing dot'],
    ['Ünïcode 歌 🎤', 'Ünïcode 歌 🎤'],
    ['  /\\?*  ', ''],
    ['...', ''],
  ])('turns %j into %j', (typed, title) => {
    expect(recordingTitle(typed)).toBe(title);
  });

  it('cuts a long name by whole characters and names the file after the title', () => {
    expect(recordingTitle('x'.repeat(300))).toHaveLength(100);
    expect(Array.from(recordingTitle('🎤'.repeat(200)))).toHaveLength(100);
    expect(recordingFileName('Hey Jude')).toBe('Hey Jude.wav');
  });
});

describe('the recorder state', () => {
  const free = { take: false, calibrating: false, micCheck: false, capture: false };

  it('refuses with a reason while something else holds the audio', () => {
    expect(startRefusal(free)).toBeNull();
    for (const key of Object.keys(free) as Array<keyof typeof free>) {
      expect(startRefusal({ ...free, [key]: true })).toEqual(expect.any(String));
    }
  });

  it('knows when a recording is under way and when leaving would lose one', () => {
    const idle = initialRecordSong();
    expect(isRecordingSong(idle)).toBe(false);
    expect(holdsRecording(idle)).toBe(false);
    expect(isRecordingSong({ ...idle, phase: 'starting' })).toBe(true);
    // Nothing has been heard yet while the share is being asked for.
    expect(holdsRecording({ ...idle, phase: 'starting' })).toBe(false);
    expect(holdsRecording({ ...idle, phase: 'recording' })).toBe(true);
    expect(holdsRecording({ ...idle, held: [{ id: 1, title: 'a', phase: 'unsaved', reason: '' }] })).toBe(true);
  });
});
