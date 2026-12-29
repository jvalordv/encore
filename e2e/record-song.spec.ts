/**
 * End-to-end proof of "Record a song" and of the line under the YouTube link
 * box, in real Chromium against the production bundle, with YouTube and the
 * Python service both replaced. A headless browser cannot pick a tab to share,
 * so the page is opened with the test seam `?captureFake`
 * (src/app/session/capture-seam.ts), which hands the recorder a tone made by
 * the engine in place of the shared sound. A microphone recording is not
 * swapped: it hears the browser's fake device.
 * Covered: a link whose owner blocks playing it elsewhere says so beside the
 * box, with Open on YouTube and Record it, and editing the box clears it; a
 * search address is named as not one video; a recording is stopped and saved,
 * appears in the Library while the song in use stays, and opens again from the
 * Library after a reload; a share with no sound says what to turn on, for a tab
 * and for the computer's sound; a microphone recording is saved without
 * touching the singer's mic, and the picked source survives a reload; with the
 * service not running the panel says so, still records, and keeps the recording
 * to send once the service is back; a refused upload keeps it too.
 */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { decodeWav } from '../src/audio/wav';
import { fileStatus, stepStatus, stubService } from './fake-service';
import type { FakeService } from './fake-service';
import { OEMBED_BLOCKED, stubOembed } from './fake-youtube';
import { PORT, SONG_FILE } from './fixtures';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let service: FakeService;
const pageErrors: string[] = [];
const strayRequests: string[] = [];

/** What the service holds for a finished recording: stems, key and melody. */
const finished = () =>
  fileStatus('file-fake', {
    separation: stepStatus('done', 1),
    key: stepStatus('done', 1),
    reference: stepStatus('done', 1),
  });

const note = () => page.getByTestId('record-song-note');
const linkNote = () => page.getByTestId('link-note-text');
const songName = () => page.evaluate(() => window.encore!.store.state.song?.name ?? '');

async function open(query = '?captureFake'): Promise<void> {
  await page.goto(`/${query}`);
  await page.waitForFunction(() => window.encore !== undefined);
}

const openRecorder = async (): Promise<void> => {
  if (!(await page.getByTestId('record-song').isVisible())) await page.getByTestId('record-song-toggle').click();
};

/** Opens the recorder, names the song and presses the start button. */
async function startRecording(name: string): Promise<void> {
  await openRecorder();
  await page.getByTestId('record-song-name').fill(name);
  await page.getByTestId('record-song-start').click();
}

/** Lets the recorder hear the stand-in tone for about a second, then saves. */
async function stopAfterASecond(): Promise<void> {
  await expect(page.getByTestId('record-song-elapsed')).toHaveText(/^0:0[1-9]$/, { timeout: 10_000 });
  await page.getByTestId('record-song-stop').click();
}

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ baseURL: `http://localhost:${PORT}`, permissions: ['microphone'] });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' }),
  );
  await context.route(/(youtube|youtube-nocookie|ytimg|googlevideo|doubleclick|googleadservices)\.com/, (route) => {
    strayRequests.push(route.request().url());
    return route.abort();
  });
  await stubOembed(context);
  // The link check asks for the player script at once, blocked video or not.
  await context.route('https://www.youtube.com/iframe_api', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }),
  );
  service = await stubService(context, 'record');
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(`uncaught: ${error.message}`));
  page.on('console', (message) => {
    // A refused link or upload is a failed request the browser logs itself.
    if (message.type() === 'error' && !message.text().includes('Failed to load resource')) {
      pageErrors.push(`console.error: ${message.text()}`);
    }
  });
});

test.beforeEach(() => {
  service.reset('record');
  service.upload = finished();
  service.status = finished();
});

test.afterEach(() => {
  expect(pageErrors, 'page errors').toEqual([]);
  expect(strayRequests, 'requests to YouTube that were not stubbed').toEqual([]);
});

test.afterAll(async () => {
  await context.close();
});

test('a blocked link says why beside the box, with a way on; editing the box clears it', async () => {
  await open();
  await expect(page.getByTestId('link-note')).toBeHidden();
  const input = page.getByTestId('link-input');
  await input.fill(`https://www.youtube.com/watch?v=${OEMBED_BLOCKED}&vl=en`);
  await page.getByTestId('link-load').click();
  await expect(linkNote()).toContainText('blocks playing it outside YouTube');
  await expect(linkNote()).toHaveAttribute('role', 'status');
  await expect(page.getByTestId('status-text')).toContainText('blocks playing it outside YouTube');
  await expect(page.getByTestId('link-open')).toBeVisible();
  await expect(page.getByTestId('link-record')).toBeVisible();

  // Open on YouTube asks for a new tab on the plain watch address.
  await page.evaluate(() => {
    const calls: unknown[][] = [];
    Object.assign(window, { openCalls: calls });
    window.open = (...args: unknown[]) => {
      calls.push(args);
      return null;
    };
  });
  await page.getByTestId('link-open').click();
  expect(await page.evaluate(() => (window as unknown as { openCalls: unknown[][] }).openCalls)).toEqual([
    [`https://www.youtube.com/watch?v=${OEMBED_BLOCKED}`, '_blank', 'noopener,noreferrer'],
  ]);

  await page.getByTestId('link-record').click();
  await expect(page.getByTestId('record-song')).toBeVisible();
  await expect(page.getByTestId('record-song-name')).toBeFocused();
  await page.getByTestId('record-song-cancel').click();
  await expect(page.getByTestId('record-song')).toBeHidden();

  await input.press('End');
  await input.press('Backspace');
  await expect(page.getByTestId('link-note')).toBeHidden();

  await input.fill('https://www.youtube.com/results?search_query=hey+jude');
  await input.press('Enter');
  await expect(linkNote()).toContainText('not a link to one video');
  await expect(page.getByTestId('link-record')).toBeHidden();
});

test('a recording is saved to the Library, leaves the song in use, and opens again after a reload', async () => {
  await open();
  await page.getByTestId('song-input').setInputFiles({
    name: 'in-use.wav',
    mimeType: 'audio/wav',
    buffer: readFileSync(SONG_FILE),
  });
  await expect(page.getByTestId('song-title')).toHaveText('in-use.wav');
  await expect(page.getByTestId('ingest-line')).toHaveText('1 song analysed.', { timeout: 30_000 });
  service.requests.length = 0;

  await page.getByTestId('play').click();
  await page.waitForFunction(() => window.encore!.store.state.player === 'playing');
  await startRecording('My Tab: Song?');
  await expect(page.getByTestId('record-song-stop')).toBeVisible();
  await page.waitForFunction(() => window.encore!.store.state.recordSong.level > 0.3);
  // The song in use was paused, and a take cannot be started meanwhile.
  expect(await page.evaluate(() => window.encore!.store.state.player)).toBe('paused');
  await page.getByTestId('record').click();
  await expect(page.getByTestId('status-text')).toContainText('A song is being recorded');
  await stopAfterASecond();

  await expect(note()).toHaveText('"My Tab Song" is in the Library.', { timeout: 30_000 });
  await expect(page.getByTestId('ingest-line')).toHaveText('1 song analysed.');
  expect(await songName()).toBe('in-use.wav');
  const uploads = service.requests.filter((r) => r.method === 'POST' && r.path === '/songs');
  expect(uploads.map((r) => r.body)).toEqual([{ filename: 'My Tab Song.wav' }]);

  await open('');
  await page.getByTestId('library-toggle').click();
  const row = page.getByTestId('library-list').getByTestId('library-item').filter({ hasText: 'My Tab Song' });
  await expect(row).toBeVisible();
  await row.getByTestId('library-load').click();
  await expect(page.getByTestId('song-title')).toHaveText('My Tab Song.wav');
  expect(await songName()).toBe('My Tab Song.wav');
  expect(service.count('GET', '/songs/file-fake/audio')).toBeGreaterThan(0);
});

test('a share with no sound says what to turn on, and nothing is sent', async () => {
  await open('?captureFake=noaudio');
  await startRecording('Quiet');
  await expect(note()).toContainText("Share tab audio");
  await expect(page.getByTestId('record-song-start')).toBeVisible();

  await page.getByTestId('record-song-source').selectOption('screen');
  await expect(page.getByTestId('record-song-hint')).toContainText('Choose Entire screen');
  await expect(page.getByTestId('record-song-start')).toHaveText("Share the screen's sound and record");
  await page.getByTestId('record-song-start').click();
  await expect(note()).toContainText('Also share system audio');
  expect(service.count('POST', '/songs')).toBe(0);
  await page.getByTestId('record-song-source').selectOption('tab');
});

test('a microphone recording is saved to the Library, and the source survives a reload', async () => {
  await open();
  await openRecorder();
  await expect(page.getByTestId('record-song-input')).toBeHidden();
  await page.getByTestId('record-song-source').selectOption('mic');
  await expect(page.getByTestId('record-song-hint')).toContainText('also picks up the room');
  await expect(page.getByTestId('record-song-start')).toHaveText('Record');
  const before = await page.evaluate(() => {
    const { input } = window.encore!.store.state;
    return { open: input.open, deviceId: input.deviceId, monitor: input.monitor };
  });

  await startRecording('From The Mic');
  await expect(page.getByTestId('record-song-source')).toBeDisabled();
  await page.waitForFunction(() => window.encore!.store.state.recordSong.level > 0.3);
  await stopAfterASecond();
  await expect(note()).toHaveText('"From The Mic" is in the Library.', { timeout: 30_000 });
  const uploads = service.requests.filter((r) => r.method === 'POST' && r.path === '/songs');
  expect(uploads.map((r) => r.body)).toEqual([{ filename: 'From The Mic.wav' }]);
  expect(
    await page.evaluate(() => {
      const { input } = window.encore!.store.state;
      return { open: input.open, deviceId: input.deviceId, monitor: input.monitor };
    }),
  ).toEqual(before);

  // The fake device's inputs are listed by name once access has been given.
  const inputs = page.getByTestId('record-song-input').locator('option');
  await expect.poll(() => inputs.count()).toBeGreaterThan(1);
  const picked = await inputs.last().getAttribute('value');
  await page.getByTestId('record-song-input').selectOption(picked!);

  // Only the stored choice is compared: this browser gives its fake inputs new
  // ids on every load.
  await open();
  await openRecorder();
  await expect(page.getByTestId('record-song-source')).toHaveValue('mic');
  expect(await page.evaluate(() => window.encore!.store.state.ui.recordInput)).toBe(picked);

  // An input that is not there falls back to the default without a word.
  await page.evaluate(() => {
    const ui = JSON.parse(localStorage.getItem('encore.ui') ?? '{}') as Record<string, unknown>;
    localStorage.setItem('encore.ui', JSON.stringify({ ...ui, recordInput: 'no-such-input' }));
  });
  await open();
  await openRecorder();
  await expect(page.getByTestId('record-song-input')).toHaveValue('');
  await startRecording('Gone Input');
  await expect(note()).toHaveText('');
  await stopAfterASecond();
  await expect(note()).toHaveText('"Gone Input" is in the Library.', { timeout: 30_000 });
  await page.getByTestId('record-song-source').selectOption('tab');
});

test('with the service not running it says so, records anyway and sends it once back', async () => {
  await open();
  service.up = false;
  await openRecorder();
  const down = page.getByTestId('record-song-service');
  await expect(down).toContainText('The service is not running');
  await startRecording('Offline');
  await expect(page.getByTestId('record-song-stop')).toBeVisible();
  await stopAfterASecond();
  const held = page.getByTestId('record-song-held');
  await expect(held).toContainText('"Offline" is not saved yet: the service is not running', { timeout: 30_000 });
  await expect(page.getByTestId('record-song-save-wav')).toBeVisible();

  service.up = true;
  await page.getByTestId('record-song-retry').click();
  await expect(note()).toHaveText('"Offline" is in the Library.', { timeout: 30_000 });
  await expect(held).toBeHidden();
  await expect(down).toBeHidden();
});

test('a refused upload keeps the recording, to save as a WAV or send again', async () => {
  await open();
  service.upload = { status: 413, detail: 'The file is too large.' };
  await startRecording('Kept');
  await stopAfterASecond();
  const held = page.getByTestId('record-song-held');
  await expect(held).toContainText('"Kept" is not saved yet: The file is too large.');

  const download = page.waitForEvent('download');
  await page.getByTestId('record-song-save-wav').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('Kept.wav');
  const bytes = readFileSync(await file.path());
  const wav = decodeWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  expect(wav.pcm.length / wav.sampleRate).toBeGreaterThan(0.8);

  service.upload = finished();
  await page.getByTestId('record-song-retry').click();
  await expect(note()).toHaveText('"Kept" is in the Library.', { timeout: 30_000 });
  await expect(held).toBeHidden();
});
