/**
 * The line under the link box (src/app/link-note.ts), and the Session writing
 * it (session/songs.ts) on the fake-parts harness: loading is said, a refusal
 * gives its reason there as well as on the status line, a blocked video offers
 * the way on, and a success or a newer load takes the line away.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeBadLink,
  initialLinkNote,
  linkNoteView,
  NOT_A_LINK,
  NOT_A_VIDEO,
  watchUrl,
} from '../src/app/link-note';
import { describeYouTubeError, YouTubeTransport } from '../src/audio/youtube-transport';
import type { EmbedHost } from '../src/audio/youtube-transport';
import { makeHarness } from './session-harness';

// No page to add the player script to; the one test that gets that far stubs
// the player's load.
vi.mock('../src/audio/youtube-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/audio/youtube-api')>()),
  loadYouTubeApi: async () => ({}),
}));

const ID = 'W2RDZNU7fFg';
const LINK = `https://www.youtube.com/watch?v=${ID}&vl=en`;

/** A host that is never built into: these loads stop before the player. */
const HOST = {} as EmbedHost;

/** Answers the oEmbed check with `status`. */
function oembed(status: number): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({ status })));
}

function harness() {
  const h = makeHarness();
  h.core.songs.attachEmbedHost(HOST);
  return h;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('describeBadLink', () => {
  it.each([
    'https://www.youtube.com/results?search_query=hey+jude',
    'youtube.com/results?search_query=x',
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/channel/UCabc',
    'https://www.youtube.com/@someone/videos',
    'https://m.youtube.com/c/someone',
    'https://www.youtube.com/',
  ])('says %s is not a link to one video', (text) => {
    expect(describeBadLink(text)).toBe(NOT_A_VIDEO);
  });

  it.each(['definitely not a link', '', 'https://example.com/results', 'https://youtube.com.evil.test/results'])(
    'says %j is no YouTube link',
    (text) => {
      expect(describeBadLink(text)).toBe(NOT_A_LINK);
    },
  );
});

describe('linkNoteView', () => {
  it('says nothing when idle and that it is loading while it loads', () => {
    expect(linkNoteView(initialLinkNote()).visible).toBe(false);
    expect(linkNoteView({ ...initialLinkNote(), phase: 'loading', text: LINK })).toMatchObject({
      visible: true,
      message: 'Loading the video…',
      openUrl: null,
    });
  });

  it('offers the two ways on only for a video that may not play here', () => {
    const failed = { phase: 'failed' as const, text: LINK, reason: 'Nope.', blockedId: null };
    expect(linkNoteView(failed)).toMatchObject({ message: 'Nope.', kind: 'error', openUrl: null });
    expect(linkNoteView({ ...failed, blockedId: ID })).toMatchObject({
      message: 'Nope. You can record its sound here instead.',
      openUrl: watchUrl(ID),
    });
    expect(watchUrl(ID)).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });
});

describe('the link note in the Session', () => {
  it('says loading, then why a blocked video failed, with its id, and on the status line too', async () => {
    oembed(401);
    const h = harness();
    const done = h.core.songs.loadLink(`  ${LINK}  `);
    expect(h.store.state.linkNote).toMatchObject({ phase: 'loading', text: LINK });
    await done;
    expect(h.store.state.linkNote).toEqual({
      phase: 'failed',
      text: LINK,
      reason: 'The owner of that video blocks playing it outside YouTube.',
      blockedId: ID,
    });
    expect(h.store.state.status.text).toContain('blocks playing it outside YouTube');
  });

  it('offers the ways on when only the player refuses, without blaming the owner alone', async () => {
    oembed(500);
    const refusal = describeYouTubeError(150);
    vi.spyOn(YouTubeTransport.prototype, 'load').mockRejectedValue(new Error(refusal));
    const h = harness();
    await h.core.songs.loadLink(LINK);
    expect(h.store.state.linkNote).toMatchObject({ phase: 'failed', reason: refusal, blockedId: ID });
  });

  it('gives the reason for a video that does not exist, with no buttons', async () => {
    oembed(404);
    const h = harness();
    await h.core.songs.loadLink(LINK);
    expect(h.store.state.linkNote).toMatchObject({
      phase: 'failed',
      reason: 'That video does not exist. Check the link.',
      blockedId: null,
    });
  });

  it('says a search address is not a link to one video', async () => {
    const h = harness();
    await h.core.songs.loadLink('https://www.youtube.com/results?search_query=x');
    expect(h.store.state.linkNote).toMatchObject({ phase: 'failed', reason: NOT_A_VIDEO });
    expect(h.store.state.status.text).toBe(NOT_A_VIDEO);
  });

  it('is taken away when a file loads, including one that overtakes a loading link', async () => {
    // The first request is the oEmbed check; the file's own service check,
    // which comes after it, is left unanswered.
    const answers: Array<(reply: { status: number }) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<{ status: number }>((resolve) => answers.push(resolve))),
    );
    const h = harness();
    const done = h.core.songs.loadLink(LINK);
    await h.core.songs.loadSong(new File(['x'], 'a.mp3', { type: 'audio/mpeg' }));
    expect(h.store.state.linkNote.phase).toBe('idle');
    answers[0]({ status: 401 });
    await done;
    expect(h.store.state.linkNote.phase).toBe('idle');
  });
});
