/**
 * End-to-end proof of borrowing another Library song's melody, in real
 * Chromium against the production bundle, with YouTube and the Python service
 * both replaced. The page is opened with the test seam `?captureFake` (a tone
 * in place of the tab's sound). Covered: a dropped karaoke file the service
 * holds offers the picker with none of the video's words, shows the service's
 * reason when a match is refused and stays usable, and names the song the
 * melody came from once matched; a YouTube karaoke video says what the first
 * take will be used for, keeps that choice over a reload, records the song's
 * sound on Play and lines the melody up by itself once the recording is
 * prepared.
 */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { fileStatus, linkStatus, REFERENCE_FIXTURE, skippedStep, stepStatus, stubService, UPLOAD_SONG_ID } from './fake-service';
import type { FakeService } from './fake-service';
import { FAKE_IFRAME_API, pasteInto, stubOembed } from './fake-youtube';
import { NO_VOCALS_FILE, PORT, SONG_FILE } from './fixtures';
import type { SongStatus } from '../src/service/types';

test.describe.configure({ mode: 'serial' });

const VIDEO = 'dQw4w9WgXcQ';
const LINK = `https://www.youtube.com/watch?v=${VIDEO}`;
const TITLE = 'Fake Video Title (Karaoke Version)';
const REFUSED = 'The arrangement differs too much from the original to follow its melody.';
const PLAN = "Encore will record this track while you sing your first take, then line up Real Song's melody.";

let context: BrowserContext;
let page: Page;
let service: FakeService;
const pageErrors: string[] = [];
const strayRequests: string[] = [];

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
  await context.route('https://www.youtube.com/iframe_api', (route) => {
    const config = JSON.stringify({ title: TITLE, durationS: 4, readyDelayMs: 30, blockedIds: [], autoEnd: true });
    return route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: FAKE_IFRAME_API.replace('__CONFIG__', config),
    });
  });
  await context.route('https://www.youtube.com/embed/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><title>fake player</title><body>fake YouTube player</body>',
    }),
  );
  service = await stubService(context, VIDEO);
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(`uncaught: ${error.message}`));
  page.on('console', (message) => {
    // A refused link is a failed request the browser logs as an error itself.
    if (message.type() === 'error' && !message.text().includes('Failed to load resource')) {
      pageErrors.push(`console.error: ${message.text()}`);
    }
  });
});

test.afterEach(() => {
  expect(pageErrors, 'page errors').toEqual([]);
  expect(strayRequests, 'requests to YouTube that were not stubbed').toEqual([]);
});

test.afterAll(async () => {
  await context.close();
});

const done = () => stepStatus('done', 1);
const noSinging = () => skippedStep('No singing found: the vocal is audible in only 3% of this track.');

/** A dropped file the service has finished with, with or without a melody. */
function prepared(melody: boolean): SongStatus {
  return fileStatus(UPLOAD_SONG_ID, { separation: done(), key: done(), reference: melody ? done() : noSinging() });
}

/** The id the Library filed the original under, once the app is up. */
function originalId(): Promise<string> {
  return page.evaluate(() => window.encore!.store.state.library.entries.find((e) => e.title === 'Real Song')!.id);
}

/** A fresh browser whose Library holds one song with a melody, "Real Song". */
async function openWithOriginal(): Promise<void> {
  service.reset(VIDEO);
  await page.goto('/?captureFake');
  await page.evaluate(async () => {
    localStorage.clear();
    const databases = await indexedDB.databases();
    for (const { name } of databases) if (name) indexedDB.deleteDatabase(name);
  });
  await page.reload();
  await page.waitForFunction(() => window.encore !== undefined);
  service.upload = prepared(true);
  await page
    .getByTestId('song-input')
    .setInputFiles({ name: 'Real Song.wav', mimeType: 'audio/wav', buffer: readFileSync(SONG_FILE) });
  await page.waitForFunction(
    () => window.encore!.store.state.library.entries.some((e) => e.title === 'Real Song' && e.melody),
    undefined,
    { timeout: 30_000 },
  );
}

/** How the stand-in's alignment to `original` ends, in the song's status. */
function alignment(state: 'done' | 'refused', original: string, status: SongStatus): SongStatus {
  return {
    ...status,
    alignment:
      state === 'done'
        ? { state, progress: 1, original_id: original, key_offset: 0, confidence: 0.9 }
        : { state, progress: 0, original_id: original, confidence: 0.2, reason: REFUSED },
  };
}

test('1. a karaoke file borrows another song\'s melody, and says why when it cannot', async () => {
  await openWithOriginal();
  const original = await originalId();
  // The only song with a melody is the one in use, so there is nothing to pick.
  await expect(page.getByTestId('reference-no-originals')).toHaveText(
    'Drop or record the original song first, then pick it here.',
  );

  service.upload = prepared(false);
  await page
    .getByTestId('song-input')
    .setInputFiles({ name: 'karaoke.wav', mimeType: 'audio/wav', buffer: readFileSync(NO_VOCALS_FILE) });
  const card = page.getByTestId('song-reference');
  const use = page.getByTestId('reference-use');
  await page.waitForFunction(() => window.encore!.store.state.reference.phase === 'skipped', undefined, {
    timeout: 30_000,
  });
  await expect(card).toBeVisible();
  await expect(page.getByTestId('reference-melody')).toHaveText('Melody: none');
  await expect(page.getByTestId('reference-get')).toBeHidden();
  await expect(page.getByTestId('reference-prompt')).toBeHidden();
  await expect(card).not.toContainText(/video|this tab/i);
  await expect(use).toBeDisabled();
  await expect(use).toHaveAttribute('data-help', /lined up with this track/);
  await page.getByTestId('reference-original').selectOption({ label: 'Real Song' });

  service.status = alignment('refused', original, prepared(false));
  await use.click();
  await expect(page.getByTestId('reference-note')).toHaveText(REFUSED, { timeout: 15_000 });
  await expect(use).toBeEnabled();
  await expect(page.getByTestId('reference-melody')).toHaveText('Melody: none');

  service.status = alignment('done', original, prepared(false));
  service.reference = { ...REFERENCE_FIXTURE, aligned_from: original };
  await use.click();
  await expect(page.getByTestId('reference-melody')).toHaveText('Melody: from Real Song (aligned)', {
    timeout: 15_000,
  });
  await expect(use).toBeDisabled();
  await expect(page.getByTestId('reference-forget')).toBeHidden();
  expect(service.requests.find((r) => r.path === `/songs/${UPLOAD_SONG_ID}/align`)?.body).toEqual({
    original_id: original,
  });
});

test('2. a karaoke video keeps the choice over a reload, records, and lines the melody up', async () => {
  await openWithOriginal();
  const original = await originalId();
  await pasteInto(page, LINK);
  await page.waitForFunction(() => window.encore!.store.state.prepare.phase === 'ready', undefined, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('reference-hint')).toContainText("Use another song's melody");
  await page.getByTestId('reference-original').selectOption({ label: 'Real Song' });
  await page.getByTestId('reference-use').click();
  await expect(page.getByTestId('reference-note')).toHaveText(PLAN);
  expect(service.count('POST', `/songs/${UPLOAD_SONG_ID}/align`)).toBe(0);

  await page.reload();
  await page.waitForFunction(() => window.encore !== undefined);
  await pasteInto(page, LINK);
  await page.waitForFunction(() => window.encore!.store.state.songRef.armed === true, undefined, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('reference-note')).toHaveText(PLAN);
  await expect(page.getByTestId('reference-original')).toHaveValue(original);

  // What the service holds once the recording is in: no melody of its own.
  const recorded = linkStatus(VIDEO, done(), { separation: done(), key: done(), reference: noSinging() });
  service.status = alignment('done', original, recorded);
  service.reference = { ...REFERENCE_FIXTURE, aligned_from: original };
  await page.getByTestId('play').click();
  await expect(page.getByTestId('reference-melody')).toHaveText('Melody: from Real Song (aligned)', {
    timeout: 60_000,
  });
  expect(service.count('POST', `/songs/yt-${VIDEO}/align`)).toBe(1);
  expect(service.count('POST', '/songs/url')).toBe(0);
  await expect(page.getByTestId('reference-forget')).toBeHidden();
});
