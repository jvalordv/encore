/**
 * Controller tests for borrowing another song's melody, on the fake-parts
 * harness with the service stubbed on the client's prototype: a file the
 * service holds is matched at once or when its steps settle; a video is taken
 * over from a held recording, or its sound is recorded first and matched
 * afterwards; and a choice survives a cancelled recording, another song, the
 * service being away and a reload, until it is forgotten or its original
 * leaves the Library.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialCapture } from '../src/app/capture';
import { recordPlanNote } from '../src/app/reference-pick';
import { memoryLibraryStore } from '../src/app/library';
import type { LibraryStore } from '../src/app/library';
import { memoryStore } from '../src/app/storage';
import type { KeyValueStore } from '../src/app/storage';
import type { YouTubeTransport } from '../src/audio/youtube-transport';
import { ServiceClient, ServiceError } from '../src/service/client';
import type { PollOutcome } from '../src/service/client';
import type { AlignmentStatus, Reference, SongStatus, StepStatus } from '../src/service/types';
import { FakeTransport, fakeLane, makeHarness, songInfo } from './session-harness';
import type { Harness } from './session-harness';

vi.mock('../src/audio/embed-follower', () => ({
  EmbedFollower: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

const step = (state: StepStatus['state'], detail: string | null = null): StepStatus => ({
  state,
  progress: state === 'done' ? 1 : 0,
  error: null,
  detail,
});

function status(id: string, reference: StepStatus, fetch = step('skipped')): SongStatus {
  return {
    song_id: id,
    source: 'file',
    steps: { fetch, separation: step('done'), key: step('done'), reference, lyrics: step('skipped') },
  };
}

const SKIPPED = step('skipped', 'No singing found: the vocal is audible in only 3% of this track.');

function borrowed(from: string): Reference {
  return {
    contour: { hop_s: 0.01, t0_s: 0, f0_hz: [0, 220, 220], confidence: [0, 1, 1] },
    notes: [{ onset_s: 0.5, offset_s: 1.5, midi: 57, cents_mean: 0, cents_std: 0, scoop_cents: 0 }],
    range: { low_midi: 57, high_midi: 57 },
    unpitched_regions: [],
    aligned_from: from,
  };
}

/** What the stubbed service does; a test changes it at its own pace. */
interface Stub {
  up: boolean;
  /** Ids of videos whose recording the service holds. */
  held: Set<string>;
  /** How the next alignment ends. */
  outcome: 'done' | 'refused';
  /** Every pair asked for, as `karaoke<original`. */
  asked: string[];
  /** Lets an upload answer, when `slow` was set. */
  release(): void;
  slow: boolean;
}

function stubService(): Stub {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stub: Stub = { up: true, held: new Set(), outcome: 'done', asked: [], release: () => release(), slow: false };
  let original = '';
  vi.spyOn(ServiceClient.prototype, 'health').mockImplementation(async () => stub.up);
  vi.spyOn(ServiceClient.prototype, 'getSong').mockImplementation(async (id) => {
    if (!stub.held.has(id)) throw new ServiceError('not-found', 'No such song.', 404);
    return status(id, SKIPPED, step('done'));
  });
  vi.spyOn(ServiceClient.prototype, 'uploadSong').mockImplementation(async () => {
    if (stub.slow) await gate;
    return status('karaoke1', SKIPPED);
  });
  vi.spyOn(ServiceClient.prototype, 'pollSong').mockImplementation(
    async (id) => ({ kind: 'settled', status: status(id, SKIPPED) }) as PollOutcome,
  );
  vi.spyOn(ServiceClient.prototype, 'fetchSongAudio').mockResolvedValue(new ArrayBuffer(8));
  vi.spyOn(ServiceClient.prototype, 'fetchStem').mockImplementation(async () => ({ bytes: new ArrayBuffer(8), gain: 1 }));
  vi.spyOn(ServiceClient.prototype, 'fetchKey').mockResolvedValue({
    tuning_cents: 0,
    segments: [{ start_s: 0, end_s: 4, tonic: 9, mode: 'minor', confidence: 0.8 }],
  });
  vi.spyOn(ServiceClient.prototype, 'fetchReference').mockImplementation(async () => borrowed(original));
  vi.spyOn(ServiceClient.prototype, 'alignSong').mockImplementation(async (id, from) => {
    stub.asked.push(`${id}<${from}`);
    original = from;
    return status(id, SKIPPED);
  });
  vi.spyOn(ServiceClient.prototype, 'pollAlignment').mockImplementation(async (_id, options) => {
    const alignment: AlignmentStatus =
      stub.outcome === 'done'
        ? { state: 'done', progress: 1, original_id: original, key_offset: 0, confidence: 0.9 }
        : { state: 'refused', progress: 0, original_id: original, reason: 'The arrangement differs too much.' };
    options?.onUpdate?.(alignment);
    return alignment;
  });
  return stub;
}

let stub: Stub;
beforeEach(() => {
  stub = stubService();
});
afterEach(() => vi.restoreAllMocks());

/** Lets every queued look at the state run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** A song with a melody in the Library, to borrow from. */
async function addOriginal(h: Harness, id: string, title: string): Promise<void> {
  await h.core.library.noteDropped(
    { id, source: 'file', title, videoId: null, fileName: `${title}.mp3`, durationS: 100 },
    { stems: true, melody: true, key: true },
  );
}

/** A browser with two originals in its Library. */
async function browser(settings?: KeyValueStore, library?: LibraryStore) {
  const h = makeHarness(undefined, undefined, settings, library);
  h.core.lane = fakeLane();
  await addOriginal(h, 'original1', 'Real Song');
  await addOriginal(h, 'original2', 'Other Song');
  return h;
}

/** A dropped karaoke file, once the service has read it. */
async function dropKaraoke(h: Harness): Promise<void> {
  await h.core.songs.loadSong(new File(['x'], 'karaoke'));
  if (!stub.slow) await vi.waitFor(() => expect(h.store.state.reference.phase).toBe('skipped'));
  await settle();
}

class FakeEmbed extends FakeTransport {
  override clock = 'embed' as const;
  videoId = 'abc123';
  readonly mute = vi.fn();
  readonly unmute = vi.fn();
  readonly destroy = vi.fn();
}

/** Makes a linked video the song, the service up, this browser able to record. */
function linkVideo(h: Harness, phase: 'ready' | 'unavailable' = 'ready'): FakeEmbed {
  vi.spyOn(h.core.capture, 'supported', 'get').mockReturnValue(true);
  const embed = new FakeEmbed();
  embed.setSong(songInfo('Video (Karaoke)', 'yt-abc123'));
  h.core.songs.embed = embed as unknown as YouTubeTransport;
  h.core.songs.active = embed;
  h.store.patch({ song: embed.info, prepare: { phase, steps: null, message: '' } });
  return embed;
}

const melodyFrom = (h: Harness): string | null | undefined => h.store.state.reference.alignedFrom;
const choices = (h: Harness) => h.store.state.ui.originals;

describe('a file the service holds', () => {
  it('is matched at once and remembered', async () => {
    const h = await browser();
    await dropKaraoke(h);
    expect(h.store.state.songRef.held).toBe(true);
    await h.core.songReference.pick.choose('original1');
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
    expect(stub.asked).toEqual(['karaoke1<original1']);
    expect(choices(h)).toEqual([{ song: 'hash-karaoke', original: 'original1', refused: false }]);
    await settle();
    expect(stub.asked).toHaveLength(1);
  });

  it('can be changed to another original', async () => {
    const h = await browser();
    await dropKaraoke(h);
    await h.core.songReference.pick.choose('original1');
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
    await h.core.songReference.pick.choose('original2');
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original2'));
    expect(stub.asked).toEqual(['karaoke1<original1', 'karaoke1<original2']);
    expect(choices(h)).toHaveLength(1);
  });

  it('is matched when the service gets to it, if chosen before', async () => {
    stub.slow = true;
    const h = await browser();
    await dropKaraoke(h);
    expect(h.store.state.songRef.held).toBeFalsy();
    await h.core.songReference.pick.choose('original1');
    await settle();
    expect(stub.asked).toEqual([]);
    stub.release();
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
  });

  it('keeps the earlier melody and the choice when the match is refused, without asking again', async () => {
    const h = await browser();
    await dropKaraoke(h);
    stub.outcome = 'refused';
    await h.core.songReference.pick.choose('original1');
    await vi.waitFor(() => expect(choices(h)[0]?.refused).toBe(true));
    expect(h.store.state.align).toMatchObject({ phase: 'refused', message: 'The arrangement differs too much.' });
    expect(h.store.state.reference.phase).toBe('skipped');
    await settle();
    expect(stub.asked).toHaveLength(1);
    // A press asks again.
    stub.outcome = 'done';
    await h.core.songReference.pick.choose('original1');
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
    expect(choices(h)[0].refused).toBe(false);
  });

  it('asks for a song the Library does not list without remembering it, and never for itself', async () => {
    const h = await browser();
    await dropKaraoke(h);
    await h.core.songReference.pick.choose('hash-karaoke');
    expect(stub.asked).toEqual([]);
    await h.core.songReference.pick.choose('unlisted');
    expect(stub.asked).toEqual(['karaoke1<unlisted']);
    expect(choices(h)).toEqual([]);
  });
});

/**
 * A service that runs one match per song, as align_job.py does: a request made
 * while one is pending is ignored. Nothing ends until `finish` is called.
 */
function oneMatchAtATime(refused: string): { finish(): void } {
  let finish = (): void => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let pending: string | null = null;
  let written = '';
  vi.spyOn(ServiceClient.prototype, 'alignSong').mockImplementation(async (id, from) => {
    stub.asked.push(`${id}<${from}`);
    pending ??= from;
    return status(id, SKIPPED);
  });
  vi.spyOn(ServiceClient.prototype, 'pollAlignment').mockImplementation(async (_id, options) => {
    await gate;
    if (options?.signal?.aborted || pending === null) return null;
    const alignment: AlignmentStatus =
      pending === refused
        ? { state: 'refused', progress: 0, original_id: pending, reason: 'The arrangement differs too much.' }
        : { state: 'done', progress: 1, original_id: pending, key_offset: 0, confidence: 0.9 };
    if (alignment.state === 'done') written = pending;
    pending = null;
    options?.onUpdate?.(alignment);
    return alignment;
  });
  vi.spyOn(ServiceClient.prototype, 'fetchReference').mockImplementation(async () => borrowed(written));
  return { finish: () => finish() };
}

describe('another original picked while a match is running', () => {
  it.each([
    ['succeeds', 'none'],
    ['is refused', 'original1'],
  ])('is matched after the first one %s', async (_how, refused) => {
    const service = oneMatchAtATime(refused);
    const h = await browser();
    await dropKaraoke(h);
    await h.core.songReference.pick.choose('original1');
    await h.core.songReference.pick.choose('original2');
    service.finish();
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original2'));
    expect(stub.asked).toEqual(['karaoke1<original1', 'karaoke1<original2', 'karaoke1<original2']);
    expect(h.store.state.align.phase).toBe('done');
    expect(choices(h)).toEqual([{ song: 'hash-karaoke', original: 'original2', refused: false }]);
  });
});

describe('a video', () => {
  it('records the sound first, saying what for, and keeps the choice', async () => {
    const h = await browser();
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    expect(h.store.state.songRef.armed).toBe(true);
    expect(h.store.state.status.text).toBe(recordPlanNote('Real Song'));
    expect(stub.asked).toEqual([]);
    expect(choices(h)[0]).toMatchObject({ song: 'yt-abc123', original: 'original1' });
  });

  it('takes over a recording the service holds, and matches it', async () => {
    const h = await browser();
    stub.held.add('yt-abc123');
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
    expect(h.store.state.prepare.phase).toBe('prepared');
    expect(h.store.state.songRef.armed).toBe(false);
    expect(stub.asked).toEqual(['yt-abc123<original1']);
  });

  it('keeps the choice through a cancelled recording, and matches after a second try', async () => {
    const h = await browser();
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    vi.spyOn(h.core.capture, 'start').mockImplementation(async () => {
      h.store.patch({ capture: { ...initialCapture(), phase: 'failed', message: 'The share was cancelled.' } });
    });
    await h.core.songReference.takeArmed();
    await settle();
    expect(choices(h)).toHaveLength(1);
    expect(stub.asked).toEqual([]);

    await h.core.songReference.pick.choose('original1');
    expect(h.store.state.songRef.armed).toBe(true);
    // The recording is uploaded and taken over, as session/capture.ts does it.
    stub.held.add('yt-abc123');
    await h.core.prepare.adopt();
    await vi.waitFor(() => expect(melodyFrom(h)).toBe('original1'));
  });

  it('leaves a choice alone while another song is in use', async () => {
    const h = await browser();
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    h.core.prepare.endPrepared();
    h.core.songs.embed = null;
    h.core.songs.active = h.player;
    await dropKaraoke(h);
    expect(h.store.state.songRef.armed).toBe(false);
    expect(stub.asked).toEqual([]);
    expect(choices(h)).toEqual([{ song: 'yt-abc123', original: 'original1', refused: false }]);
  });

  it('takes the choice up once a service that was down answers', async () => {
    const h = await browser();
    stub.up = false;
    linkVideo(h, 'unavailable');
    await h.core.songReference.pick.choose('original1');
    await settle();
    expect(h.store.state.songRef.armed).toBe(false);
    expect(choices(h)).toHaveLength(1);
    stub.up = true;
    h.core.prepare.checkService();
    await vi.waitFor(() => expect(h.store.state.songRef.armed).toBe(true));
  });

  it('arms again after a reload', async () => {
    const settings = memoryStore();
    const library = memoryLibraryStore();
    const first = await browser(settings, library);
    linkVideo(first);
    await first.core.songReference.pick.choose('original1');

    const second = makeHarness(undefined, undefined, settings, library);
    await vi.waitFor(() => expect(second.store.state.library.entries).toHaveLength(2));
    linkVideo(second);
    await vi.waitFor(() => expect(second.store.state.songRef.armed).toBe(true));
    expect(second.store.state.status.text).toBe(recordPlanNote('Real Song'));
  });

  it('disarms and forgets when told to', async () => {
    const h = await browser();
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    h.core.songReference.pick.forget();
    expect(h.store.state.songRef.armed).toBe(false);
    expect(choices(h)).toEqual([]);
  });

  it('drops a choice quietly when its original leaves the Library, or on Reset all', async () => {
    const h = await browser();
    linkVideo(h);
    await h.core.songReference.pick.choose('original1');
    await h.core.library.removeEntry('original1');
    await vi.waitFor(() => expect(h.store.state.songRef.armed).toBe(false));
    expect(choices(h)).toEqual([]);

    await h.core.songReference.pick.choose('original2');
    expect(h.store.state.songRef.armed).toBe(true);
    h.core.ui.reset();
    await vi.waitFor(() => expect(h.store.state.songRef.armed).toBe(false));
  });
});
