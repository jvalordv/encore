/**
 * Controller tests for "Record a song" (session/record-song.ts) on the
 * fake-parts harness, with the recorder and the service stubbed: a stopped
 * recording becomes a WAV named after its title that joins the Library through
 * the ingest queue without replacing the song in use and reopens from the
 * service's copy, silence and a share with no sound save nothing, a service
 * that is down or an upload that fails keeps the WAV to save or send again, and
 * nothing else may run while it records. For each source the real recorder
 * then runs over a fake stream: what is really asked of the browser, the
 * singer's mic left alone, an unplugged input and a source that clips.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NAME_NEEDED,
  RECORD_SOURCES,
  RECORDING_SONG_BUSY,
  STILL_PROCESSED,
} from '../src/app/record-song';
import type { RecordSource } from '../src/app/record-song';
import { exportSettingsText, parseSettingsText } from '../src/app/settings-io';
import { PcmCapture } from '../src/audio/capture';
import { MicCapture } from '../src/audio/mic';
import { SoundRecorder } from '../src/audio/sound-recorder';
import type { SoundRecorderHooks } from '../src/audio/sound-recorder';
import { decodeWav } from '../src/audio/wav';
import { ServiceClient, ServiceError } from '../src/service/client';
import type { PollOutcome } from '../src/service/client';
import type { SongStatus, StepStatus } from '../src/service/types';
import { makeHarness, songInfo } from './session-harness';

const RATE = 8000;
const SONG_ID = 'file-recorded';

function step(state: StepStatus['state']): StepStatus {
  return { state, progress: state === 'done' ? 1 : 0, error: null, detail: null };
}

const STATUS: SongStatus = {
  song_id: SONG_ID,
  title: 'My Song',
  duration_s: 1,
  source: 'file',
  steps: {
    fetch: step('skipped'),
    separation: step('done'),
    key: step('skipped'),
    reference: step('done'),
    lyrics: step('skipped'),
  },
};

/** One second of tone between two seconds of silence, or silence alone. */
function heard(silent = false): Float32Array {
  const pcm = new Float32Array(RATE * 5);
  if (!silent) for (let i = RATE * 2; i < RATE * 3; i += 1) pcm[i] = 0.5 * Math.sin(i / 3);
  return pcm;
}

let hooks: SoundRecorderHooks;
let hasAudio: boolean;
let pcm: Float32Array;

function stubRecorder() {
  return {
    request: vi.spyOn(SoundRecorder.prototype, 'request').mockImplementation(async () => hasAudio),
    start: vi.spyOn(SoundRecorder.prototype, 'start').mockImplementation(async (h) => {
      hooks = h;
    }),
    finish: vi
      .spyOn(SoundRecorder.prototype, 'finish')
      .mockImplementation(async () => ({ pcm, sampleRate: RATE })),
    cancel: vi.spyOn(SoundRecorder.prototype, 'cancel').mockResolvedValue(undefined),
  };
}

function stubService() {
  return {
    health: vi.spyOn(ServiceClient.prototype, 'health').mockResolvedValue(true),
    upload: vi.spyOn(ServiceClient.prototype, 'uploadSong').mockResolvedValue(STATUS),
    poll: vi
      .spyOn(ServiceClient.prototype, 'pollSong')
      .mockResolvedValue({ kind: 'settled', status: STATUS } as PollOutcome),
    get: vi.spyOn(ServiceClient.prototype, 'getSong').mockResolvedValue(STATUS),
    audio: vi.spyOn(ServiceClient.prototype, 'fetchSongAudio').mockResolvedValue(new ArrayBuffer(8)),
  };
}

let recorder: ReturnType<typeof stubRecorder>;
let service: ReturnType<typeof stubService>;

beforeEach(() => {
  hasAudio = true;
  pcm = heard();
  vi.spyOn(PcmCapture, 'isSupported').mockReturnValue(true);
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn() } });
  recorder = stubRecorder();
  service = stubService();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function harness() {
  const h = makeHarness();
  h.player.setSong(songInfo('in-use.mp3', 'hash-in-use'));
  h.core.songs.syncTransport();
  return h;
}

describe('recording a song', () => {
  it('saves what was heard to the Library without replacing the song in use', async () => {
    const h = harness();
    h.player.play();
    await h.core.recordSong.start('My: Song');
    expect(h.store.state.recordSong.phase).toBe('recording');
    // The song in use was paused for the recording.
    expect(h.player.state).toBe('paused');
    hooks.onProgress(2.5, 0.4, false);
    expect(h.store.state.recordSong).toMatchObject({ elapsedS: 2.5, level: 0.4 });

    await h.core.recordSong.stop();

    const [file] = service.upload.mock.calls[0];
    expect(file.name).toBe('My Song.wav');
    const wav = decodeWav(await file.arrayBuffer());
    // The second of tone and a quarter second either side.
    expect(wav.pcm.length / wav.sampleRate).toBeCloseTo(1.5, 1);
    expect(h.store.state.recordSong).toMatchObject({
      phase: 'idle',
      held: [],
      note: '"My Song" is in the Library.',
    });
    expect(h.core.recordSong.file(1)).toBeNull();
    await vi.waitFor(() =>
      expect(h.store.state.library.entries).toMatchObject([
        { id: SONG_ID, title: 'My Song', fileName: 'My Song.wav', source: 'file', melody: true, stems: true },
      ]),
    );
    expect(h.store.state.song?.hash).toBe('hash-in-use');
    expect(h.player.load).not.toHaveBeenCalled();
  });

  it('reopens from the Library with the audio the service holds', async () => {
    const h = harness();
    await h.core.recordSong.start('My Song');
    await h.core.recordSong.stop();
    await vi.waitFor(() => expect(h.store.state.library.entries).toHaveLength(1));

    expect(await h.core.library.loadEntry(SONG_ID)).toBe(true);
    expect(service.audio).toHaveBeenCalledWith(SONG_ID);
    expect(h.store.state.song).toMatchObject({ hash: SONG_ID, name: 'My Song.wav' });
    await vi.waitFor(() => expect(h.store.state.library.entries[0].title).toBe('My Song'));
  });

  it('keeps what was heard when the share ends or the length cap is reached', async () => {
    for (const end of ['onSourceEnded', 'onFull'] as const) {
      const h = harness();
      await h.core.recordSong.start('Ended');
      hooks[end]();
      await vi.waitFor(() => expect(h.store.state.recordSong.note).toBe('"Ended" is in the Library.'));
    }
    expect(service.upload).toHaveBeenCalledTimes(2);
  });

  it('asks for a name first', async () => {
    const h = harness();
    await h.core.recordSong.start('   ');
    expect(h.store.state.recordSong.note).toBe(NAME_NEEDED);
    expect(recorder.request).not.toHaveBeenCalled();
  });

  it('records with the service down, says so first, and keeps the WAV until it is back', async () => {
    service.health.mockResolvedValue(false);
    const h = harness();
    h.core.recordSong.open();
    await vi.waitFor(() => expect(h.store.state.recordSong.serviceDown).toBe(true));

    await h.core.recordSong.start('Later');
    expect(h.store.state.recordSong.phase).toBe('recording');
    await h.core.recordSong.stop();
    expect(h.store.state.recordSong.held).toMatchObject([
      { title: 'Later', phase: 'unsaved', reason: 'the service is not running, so it was not saved.' },
    ]);
    expect(h.core.recordSong.file(1)?.name).toBe('Later.wav');
    expect(service.upload).not.toHaveBeenCalled();

    // Still down: nothing is lost by trying.
    await h.core.recordSong.retry(1);
    expect(h.store.state.recordSong.held).toMatchObject([{ phase: 'unsaved' }]);
    expect(h.core.recordSong.file(1)).not.toBeNull();

    service.health.mockResolvedValue(true);
    await h.core.recordSong.retry(1);
    expect(h.store.state.recordSong).toMatchObject({ held: [], serviceDown: false });
  });

  it('says what to do about a share with no sound, and about silence, saving nothing', async () => {
    const h = harness();
    hasAudio = false;
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong).toMatchObject({ phase: 'idle', note: RECORD_SOURCES.tab.noSound });

    hasAudio = true;
    pcm = heard(true);
    await h.core.recordSong.start('My Song');
    await h.core.recordSong.stop();
    expect(h.store.state.recordSong).toMatchObject({
      phase: 'idle',
      note: RECORD_SOURCES.tab.nothingHeard,
      held: [],
    });
    expect(service.upload).not.toHaveBeenCalled();
    expect(h.store.state.library.entries).toEqual([]);
  });

  it('says a dismissed share was cancelled', async () => {
    recorder.request.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    const h = harness();
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toBe('The share was cancelled, so nothing was recorded.');
    expect(h.core.recordSong.busy).toBe(false);
  });

  it('throws a recording away on Cancel', async () => {
    const h = harness();
    await h.core.recordSong.start('My Song');
    await h.core.recordSong.cancel();
    expect(recorder.cancel).toHaveBeenCalled();
    expect(recorder.finish).not.toHaveBeenCalled();
    expect(service.upload).not.toHaveBeenCalled();
    expect(h.store.state.recordSong.phase).toBe('idle');
  });

  it('keeps the WAV when the upload fails, and sends it again on Try again', async () => {
    service.upload.mockRejectedValueOnce(new ServiceError('rejected', 'The disk is full.', 413));
    const h = harness();
    await h.core.recordSong.start('My Song');
    await h.core.recordSong.stop();
    expect(h.store.state.recordSong.held).toEqual([
      { id: 1, title: 'My Song', phase: 'unsaved', reason: 'The disk is full.' },
    ]);
    expect(h.core.recordSong.file(1)?.name).toBe('My Song.wav');
    // No row for audio that only this page holds.
    expect(h.store.state.library.entries).toEqual([]);

    await h.core.recordSong.retry(1);
    expect(h.store.state.recordSong.held).toEqual([]);
    await vi.waitFor(() => expect(h.store.state.library.entries).toHaveLength(1));
  });

  it('keeps the WAV when the service goes away, or cannot separate the vocal', async () => {
    const h = harness();
    await h.core.recordSong.start('Gone');
    service.health.mockResolvedValue(false);
    await h.core.recordSong.stop();
    expect(h.store.state.recordSong.held).toMatchObject([
      { phase: 'unsaved', reason: 'the service is not running, so it was not saved.' },
    ]);

    service.health.mockResolvedValue(true);
    service.upload.mockResolvedValue({
      ...STATUS,
      steps: {
        ...STATUS.steps,
        separation: { state: 'failed', progress: 0, error: 'Separation failed.', detail: null },
      },
    });
    await h.core.recordSong.retry(1);
    expect(h.store.state.recordSong.held).toMatchObject([{ phase: 'unsaved', reason: 'Separation failed.' }]);
    expect(h.core.recordSong.file(1)).not.toBeNull();
  });

  it('loads a file dropped while a recording is still being analysed', async () => {
    let release: () => void = () => {};
    service.upload.mockImplementation(async (file) => {
      if (file.name === 'My Song.wav') await new Promise<void>((resolve) => (release = resolve));
      return STATUS;
    });
    const h = harness();
    await h.core.recordSong.start('My Song');
    const saved = h.core.recordSong.stop();
    await vi.waitFor(() => expect(service.upload).toHaveBeenCalled());
    h.core.ingest.addFiles([new File(['dropped'], 'b.mp3', { type: 'audio/mpeg' })]);
    await vi.waitFor(() => expect(h.store.state.song?.name).toBe('b.mp3'));
    release();
    await saved;
    expect(h.store.state.recordSong.held).toEqual([]);
  });

  it('keeps takes, calibration, the Mic check and the video capture out while it records', async () => {
    const h = harness();
    await h.core.recordSong.start('My Song');
    for (const attempt of [
      () => h.core.takes.toggleRecord(),
      () => h.core.latency.calibrate(),
      () => h.core.micCheck.start('low' as never),
    ]) {
      h.store.setStatus('');
      await attempt();
      expect(h.store.state.status.text).toBe(RECORDING_SONG_BUSY);
    }
    expect(h.store.state.recording).toBe(false);
    expect(h.store.state.calibrating).toBe(false);
    expect(h.mic.open).not.toHaveBeenCalled();
  });

  it('refuses to start while a take or a calibration runs', async () => {
    const h = harness();
    h.store.patch({ recording: true });
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toContain('take');
    h.store.patch({ recording: false, calibrating: true });
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toContain('calibration');
    expect(recorder.request).not.toHaveBeenCalled();
  });
});

/** An audio or video track the browser would hand over; `end` unplugs it. */
function fakeTrack(settings: MediaTrackSettings = {}) {
  const ended: Array<() => void> = [];
  return {
    stop: vi.fn(),
    addEventListener: (_type: string, cb: () => void) => void ended.push(cb),
    getSettings: () => settings,
    end: () => ended.forEach((cb) => cb()),
  };
}

function fakeStream(audio = [fakeTrack()], video = [fakeTrack()]) {
  let pictures = video;
  return {
    audio,
    video,
    getAudioTracks: () => audio,
    getVideoTracks: () => pictures,
    getTracks: () => [...audio, ...pictures],
    removeTrack: (track: unknown) => void (pictures = pictures.filter((t) => t !== track)),
  };
}

/**
 * The real recorder over fake browser calls: only the worklet is replaced, and
 * `feed` hands the recorder a block as the worklet would.
 */
function realSources(options: { saved?: Record<string, unknown> } = {}) {
  for (const spy of Object.values(recorder)) spy.mockRestore();
  let tap: (t: number, samples: Float32Array) => void = () => {};
  vi.spyOn(PcmCapture.prototype, 'load').mockResolvedValue(undefined);
  vi.spyOn(PcmCapture.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(PcmCapture.prototype, 'stop').mockResolvedValue({
    pcm: new Float32Array(0),
    sampleRate: RATE,
    startedAtContextS: 0,
  });
  vi.spyOn(PcmCapture.prototype, 'onChunk').mockImplementation((cb) => {
    tap = cb;
    return () => {};
  });
  vi.spyOn(MicCapture, 'isSupported').mockReturnValue(true);
  const stream = fakeStream();
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream);
  const getDisplayMedia = vi.fn(async (_options: Record<string, unknown>) => stream);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia, getDisplayMedia, enumerateDevices: async () => [] },
  });
  const h = makeHarness(options.saved);
  Object.assign(h.engine.context, {
    sampleRate: RATE,
    createMediaStreamSource: () => ({ disconnect: vi.fn() }),
  });
  const feed = (samples: Float32Array): void => tap(0, samples);
  return { h, stream, getUserMedia, getDisplayMedia, feed };
}

/** The audio constraints of the n-th microphone request. */
const asked = (getUserMedia: ReturnType<typeof realSources>['getUserMedia'], n = 0) =>
  getUserMedia.mock.calls[n][0].audio as MediaTrackConstraints;

const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

describe('the source recorded from', () => {
  it('asks for another tab by default, and keeps no picture', async () => {
    const { h, stream, getDisplayMedia, getUserMedia } = realSources();
    await h.core.recordSong.start('My Song');
    expect(getDisplayMedia).toHaveBeenCalledWith(
      expect.objectContaining({ selfBrowserSurface: 'exclude', audio: expect.objectContaining(RAW) }),
    );
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(stream.video[0].stop).toHaveBeenCalled();
    expect(stream.getVideoTracks()).toEqual([]);
  });

  it("asks for the whole screen with the computer's sound, and keeps no picture", async () => {
    const { h, stream, getDisplayMedia } = realSources();
    h.core.recordSong.choose({ recordSource: 'screen' });
    await h.core.recordSong.start('My Song');
    expect(getDisplayMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        video: { displaySurface: 'monitor' },
        systemAudio: 'include',
        audio: { ...RAW, suppressLocalAudioPlayback: false },
      }),
    );
    expect(h.store.state.recordSong.phase).toBe('recording');
    expect(stream.getVideoTracks()).toEqual([]);
  });

  it('gives a share of the screen with no sound its own reason', async () => {
    const { h, getDisplayMedia } = realSources();
    getDisplayMedia.mockResolvedValue(fakeStream([]));
    h.core.recordSong.choose({ recordSource: 'screen' });
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong).toMatchObject({ phase: 'idle', note: RECORD_SOURCES.screen.noSound });
  });

  it('records the singing mic unprocessed in speaker mode, and leaves it and the setting alone', async () => {
    const { h, getUserMedia, getDisplayMedia } = realSources({
      saved: { monitor: 'speakers', inputDeviceId: 'singing' },
    });
    h.core.recordSong.choose({ recordSource: 'mic' });
    await h.core.recordSong.start('My Song');
    expect(asked(getUserMedia)).toMatchObject({ ...RAW, deviceId: { exact: 'singing' } });
    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect(h.mic.open).not.toHaveBeenCalled();
    expect(h.mic.close).not.toHaveBeenCalled();
    expect(h.core.current).toMatchObject({ monitor: 'speakers', inputDeviceId: 'singing' });
    expect(h.store.state.recordSong.note).toBe('');
  });

  it("records the input picked for it, not the singer's", async () => {
    const { h, getUserMedia } = realSources({ saved: { inputDeviceId: 'singing' } });
    h.core.recordSong.choose({ recordSource: 'mic', recordInput: 'line' });
    await h.core.recordSong.start('My Song');
    expect(asked(getUserMedia).deviceId).toEqual({ exact: 'line' });
    expect(h.core.current.inputDeviceId).toBe('singing');
  });

  it('falls back quietly to the singing mic when the picked input is gone', async () => {
    const { h, stream, getUserMedia } = realSources({ saved: { inputDeviceId: 'singing' } });
    getUserMedia.mockRejectedValueOnce(new DOMException('gone', 'OverconstrainedError'));
    getUserMedia.mockResolvedValue(stream);
    h.core.recordSong.choose({ recordSource: 'mic', recordInput: 'line' });
    await h.core.recordSong.start('My Song');
    expect(asked(getUserMedia, 1).deviceId).toEqual({ exact: 'singing' });
    expect(h.store.state.recordSong).toMatchObject({ phase: 'recording', note: '' });
  });

  it("says why a blocked or missing input cannot be used, in the mic's words", async () => {
    const { h, getUserMedia } = realSources();
    h.core.recordSong.choose({ recordSource: 'mic' });
    getUserMedia.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toContain('Microphone access is blocked');
    getUserMedia.mockRejectedValue(new DOMException('no', 'NotFoundError'));
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toContain('That microphone was not found');
    expect(h.core.recordSong.busy).toBe(false);
  });

  it('says when the browser kept voice processing on', async () => {
    const { h, getUserMedia } = realSources();
    getUserMedia.mockResolvedValue(fakeStream([fakeTrack({ echoCancellation: true })], []));
    h.core.recordSong.choose({ recordSource: 'mic' });
    await h.core.recordSong.start('My Song');
    expect(h.store.state.recordSong.note).toBe(STILL_PROCESSED);
  });

  it('keeps what was heard when the input is unplugged', async () => {
    const { h, stream, feed } = realSources();
    h.core.recordSong.choose({ recordSource: 'mic' });
    await h.core.recordSong.start('Unplugged');
    feed(heard());
    stream.audio[0].end();
    await vi.waitFor(() => expect(h.store.state.recordSong.note).toBe('"Unplugged" is in the Library.'));
    const wav = decodeWav(await service.upload.mock.calls[0][0].arrayBuffer());
    expect(wav.pcm.length / wav.sampleRate).toBeCloseTo(1.5, 1);
  });

  it('says when the sound is clipping, and stops saying it', async () => {
    const { h, feed } = realSources();
    h.core.recordSong.choose({ recordSource: 'mic' });
    await h.core.recordSong.start('Hot');
    feed(new Float32Array(RATE / 4).fill(0.5));
    expect(h.store.state.recordSong.clipping).toBe(false);
    feed(new Float32Array(RATE / 4).fill(1));
    expect(h.store.state.recordSong.clipping).toBe(true);
    feed(new Float32Array(RATE * 3).fill(0.5));
    expect(h.store.state.recordSong.clipping).toBe(false);
  });

  it('is remembered with the input, and travels in the settings export', () => {
    const h = harness();
    h.core.recordSong.choose({ recordSource: 'mic', recordInput: 'line' });
    const reloaded = makeHarness(undefined, undefined, h.settingsStore);
    expect(reloaded.store.state.ui).toMatchObject({ recordSource: 'mic', recordInput: 'line' });

    const extras = { skin: 'studio', autoAdvance: false, profiles: [], ui: h.store.state.ui };
    const text = exportSettingsText(h.core.current, extras, false);
    expect(parseSettingsText(text, h.core.current, ['studio'])?.ui).toMatchObject({
      recordSource: 'mic',
      recordInput: 'line',
    });
  });

  it('drops a value that is not a source or an input', () => {
    const h = harness();
    h.core.ui.set({ recordSource: 'radio' as RecordSource, recordInput: 7 as unknown as string });
    expect(h.store.state.ui).toMatchObject({ recordSource: 'tab', recordInput: null });
  });
});
