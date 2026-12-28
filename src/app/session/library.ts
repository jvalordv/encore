/**
 * The Library and the favorites playlist: remembers each song as it loads,
 * keeps favorites ordered, loads an entry again (a link as a video, an upload
 * back from the service), plays the favorites through with Next, Previous and
 * auto-advance, and moves the list to and from a JSON file. The entries live
 * in a LibraryStore (IndexedDB, src/app/library.ts) and are mirrored into
 * `state.library`, which the panel draws. Writes are queued so a load noting
 * itself and a click on a star never overwrite each other. Nothing here
 * touches a song's takes: removing an entry leaves them with the song.
 */
import { songStarsBySong } from '../../analysis/stars';
import { daysSung } from '../../analysis/streak';
import { ServiceClient } from '../../service/client';
import { entryAfterLoad, isVideoId, memoryLibraryStore, newestFirst } from '../library';
import type { LibraryEntry, LibraryStore, LoadedSong } from '../library';
import { describeImport, exportFavorites, parseFavorites } from '../library-share';
import { serviceOnly } from '../library-state';
import type { LibraryState, LibraryView } from '../library-state';
import { addFavorite, advanceTarget, favoritesOf, moveFavorite, neighbour, removeFavorite } from '../playlist';
import { takesOfProfile } from '../profiles';
import type { SessionCore } from './core';
import { messageOf } from './helpers';
import { MIC_CHECK_SONG_KEY } from './mic-check';

/** Settings-store key of the auto-advance choice ('off'; anything else is on). */
const AUTO_ADVANCE_KEY = 'autoAdvance';

/** Owns the Library state and the favorites playlist. */
export class LibraryController {
  private entries: LibraryEntry[] = [];
  private readonly ready: Promise<LibraryStore>;
  private chain: Promise<unknown> = Promise.resolve();
  // The favorite being loaded by the playlist; while set, a song change is
  // the playlist's own and does not end it.
  private expected: string | null = null;
  private serviceToken = 0;
  // The take whose song is opening for a replay; a second press is ignored.
  private opening: string | null = null;

  constructor(
    private readonly core: SessionCore,
    store: Promise<LibraryStore>,
  ) {
    const autoAdvance = core.settingsStore.get(AUTO_ADVANCE_KEY) !== 'off';
    core.store.patch({ library: { ...core.store.state.library, autoAdvance, view: core.ui.get().libraryView } });
    this.ready = store
      .catch(() => memoryLibraryStore())
      .then(async (backing) => {
        const listed = await backing.list().catch(() => null);
        this.entries = newestFirst(listed ?? []);
        this.publish();
        // An unreadable list says nothing about which songs are still there.
        if (listed !== null) this.pruneChoices();
        void this.refreshCounts();
        return backing;
      });
    core.store.subscribe((state, changed) => {
      if (changed.has('song')) this.onSongChange(state.song?.hash ?? null);
      if (changed.has('karaoke') || changed.has('reference') || changed.has('key')) this.notePrepared();
      // Stars and the streak are the active singer's, so a new singer redraws them.
      if (changed.has('takes') || changed.has('profiles')) void this.refreshCounts();
    });
  }

  private get state(): LibraryState {
    return this.core.store.state.library;
  }

  private set(fields: Partial<LibraryState>): void {
    this.core.store.patch({ library: { ...this.state, ...fields } });
  }

  private publish(): void {
    this.set({ entries: [...this.entries] });
  }

  /** Queues a change to the store, so changes apply one after another. */
  private mutate(work: (store: LibraryStore) => Promise<void>): Promise<void> {
    const run = this.chain.then(async () => work(await this.ready));
    this.chain = run.catch(() => {});
    return run.catch((error: unknown) => {
      this.core.store.setStatus(`The Library could not be saved: ${messageOf(error)}`, 'warn');
    });
  }

  /** Writes changed entries into the list and the store. */
  private async save(store: LibraryStore, changed: readonly LibraryEntry[]): Promise<void> {
    if (changed.length === 0) return;
    const byId = new Map(this.entries.map((e) => [e.id, e]));
    for (const entry of changed) byId.set(entry.id, entry);
    this.entries = newestFirst([...byId.values()]);
    await store.putMany(changed);
    this.publish();
  }

  /** Remembers a song that has just loaded (a new entry, or a refreshed one). */
  noteLoaded(song: LoadedSong): Promise<void> {
    return this.mutate(async (store) => {
      const existing = this.entries.find((e) => e.id === song.id) ?? null;
      await this.save(store, [entryAfterLoad(existing, song, Date.now())]);
      await this.refreshCounts();
    });
  }

  /**
   * Adds a song that was dropped with others and not loaded, and marks what the
   * service made for it (the row's Melody, Key and Backing badge). A song
   * already in the Library keeps its title, favorite and play time; a flag set
   * stays set.
   */
  noteDropped(song: LoadedSong, made: { stems: boolean; melody: boolean; key: boolean }): Promise<void> {
    return this.mutate(async (store) => {
      const existing = this.entries.find((e) => e.id === song.id);
      // Never played, so it is not newest-played.
      const base = existing ?? { ...entryAfterLoad(null, song, Date.now()), lastPlayedAt: null };
      await this.save(store, [
        {
          ...base,
          stems: base.stems || made.stems,
          melody: base.melody || made.melody,
          key: base.key || made.key,
        },
      ]);
    });
  }

  /**
   * Marks the song in use once its stems, melody or key arrive, which is what
   * the row's Melody and Key badge says. A flag set stays set.
   */
  private notePrepared(): void {
    const { song, karaoke, reference, key: keyState } = this.core.store.state;
    const stems = karaoke.phase === 'ready';
    const melody = reference.phase === 'ready';
    const key = keyState.phase === 'ready';
    const id = song?.hash;
    if (!id || !(stems || melody || key)) return;
    void this.mutate(async (store) => {
      const entry = this.entries.find((e) => e.id === id);
      if (!entry || ((entry.stems || !stems) && (entry.melody || !melody) && (entry.key || !key))) return;
      await this.save(store, [
        { ...entry, stems: entry.stems || stems, melody: entry.melody || melody, key: entry.key || key },
      ]);
    });
  }

  /** Reads the summaries of every saved take for the rows (never the recordings). */
  private async refreshCounts(): Promise<void> {
    try {
      const all = await (await this.core.takesReady).list();
      const { activeId, legacyId } = this.core.store.state.profiles;
      // The rows count and list these per song and per singer (song-takes.ts);
      // stars and days below are the active singer's.
      const songTakes = all.filter((take) => take.kind !== 'mic-check');
      const takes = takesOfProfile(all, activeId, legacyId);
      const stars: Record<string, number> = {};
      const measures: LibraryState['songStarMeasure'] = {};
      for (const [hash, s] of Object.entries(songStarsBySong(takes))) {
        stars[hash] = s.stars;
        measures[hash] = s.measure;
      }
      this.set({ takes: songTakes, songStars: stars, songStarMeasure: measures, daysSung: daysSung(takes) });
    } catch {
      // The count is a nicety; a take store that will not answer leaves it.
    }
  }

  /** Reads the service's songs for the "On the service" group. */
  private async refreshService(): Promise<void> {
    const token = ++this.serviceToken;
    await this.ready;
    const client = new ServiceClient({ baseUrl: this.core.current.serviceUrl });
    let rows: Awaited<ReturnType<ServiceClient['listSongs']>> = [];
    try {
      if (await client.health()) rows = await client.listSongs();
    } catch {
      rows = [];
    }
    if (token === this.serviceToken) this.set({ onService: serviceOnly(rows, this.entries) });
  }

  /** Shows or hides the Library; showing it refreshes what it counts. */
  setOpen(open: boolean): void {
    if (this.state.open === open) return;
    this.set({ open, ...(open ? {} : { notice: '' }) });
    if (open) {
      void this.refreshCounts();
      void this.refreshService();
    }
  }

  /** Chooses the list the panel shows. */
  setView(view: LibraryView): void {
    this.core.ui.set({ libraryView: view });
    if (this.state.view !== view) this.set({ view });
  }

  /** Stars an entry, or takes the star off. */
  toggleFavorite(id: string): Promise<void> {
    return this.mutate(async (store) => {
      const entry = this.entries.find((e) => e.id === id);
      if (!entry) return;
      await this.save(store, entry.favorite ? removeFavorite(this.entries, id) : addFavorite(this.entries, id));
    });
  }

  /** Moves a favorite one place up or down the playlist. */
  moveFavorite(id: string, step: -1 | 1): Promise<void> {
    return this.mutate((store) => this.save(store, moveFavorite(this.entries, id, step)));
  }

  /** Removes an entry from the Library; its takes stay with the song. */
  removeEntry(id: string): Promise<void> {
    return this.mutate(async (store) => {
      const entry = this.entries.find((e) => e.id === id);
      if (!entry) return;
      await this.save(store, removeFavorite(this.entries, id).filter((e) => e.id !== id));
      await store.remove(id);
      this.entries = this.entries.filter((e) => e.id !== id);
      this.set({ notice: `Removed ${entry.title}. Its takes are kept.` });
      this.publish();
      this.pruneChoices();
      void this.refreshService();
    });
  }

  /**
   * Forgets what was remembered about songs no longer in the Library (their
   * open rows, and their use as another song's original), so it neither piles
   * up nor travels in an export.
   */
  private pruneChoices(): void {
    const { libraryExpanded, originals } = this.core.ui.get();
    const ids = new Set(this.entries.map((e) => e.id));
    // A choice that changes nothing is not written again.
    this.core.ui.set({
      libraryExpanded: libraryExpanded.filter((id) => ids.has(id)),
      originals: originals.filter((choice) => ids.has(choice.original)),
    });
  }

  /**
   * Loads an entry as the song; with `play`, starts it once it is in. True
   * when it is the song afterwards. A failed load leaves the song in use and
   * says why on the status line (an upload needs the service).
   */
  async loadEntry(id: string, options: { play?: boolean } = {}): Promise<boolean> {
    await this.ready;
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return false;
    this.setOpen(false);
    return this.loadThen(entry.id, options.play === true, () =>
      entry.source === 'youtube' && entry.videoId !== null
        ? this.core.songs.loadLink(`https://www.youtube.com/watch?v=${entry.videoId}`)
        : this.core.songs.loadStored(entry.id, entry.fileName ?? entry.title),
    );
  }

  /**
   * Opens a take from the Library: loads its song (unless it is the song in
   * use), then, in learning mode, shows the take's report card. In karaoke
   * mode the song alone is loaded. True once the song is the one in use.
   */
  async openTake(songId: string, takeId: string): Promise<boolean> {
    const loaded =
      this.core.store.state.song?.hash === songId ? (this.setOpen(false), true) : await this.loadEntry(songId);
    if (!loaded) return false;
    const { mode, takes } = this.core.store.state;
    if (mode === 'learning' && takes.some((t) => t.id === takeId && t.report)) {
      this.core.scoring.showReport(takeId);
    }
    return true;
  }

  /**
   * Replays a take from the Library. The replay lays the voice over its song
   * (and over the video's own sound for a YouTube song), so for a take of
   * another song this opens that song first, the way Open does but with the
   * drawer left up (its Stop button is in it), and replays once it is ready.
   * Nothing is fetched again that is stored. While a take is being recorded
   * nothing happens but a plain line. A second press while a song opens does
   * nothing; a song that cannot be loaded is said so in one line and the song
   * in use stays.
   */
  async replayTake(takeId: string): Promise<void> {
    const take = this.state.takes.find((t) => t.id === takeId);
    if (!take) return;
    const { store, takes } = this.core;
    if (store.state.recording || store.state.calibrating || takes.startingRecord) {
      this.set({ notice: 'Finish recording before replaying a take.' });
      return;
    }
    if (take.songHash === store.state.song?.hash) {
      this.set({ notice: '' });
      await takes.playTake(takeId);
      return;
    }
    if (this.opening !== null) return;
    this.opening = takeId;
    try {
      this.set({ notice: `Opening ${take.songName} to replay…` });
      const outcome = await this.openSong(take.songHash, take.songName);
      // A newer load (Open, Load, a drop) took over and says its own piece.
      if (outcome === 'superseded') {
        this.set({ notice: '' });
        return;
      }
      if (outcome === 'failed') {
        // The load failure is on the status line; a closed drawer has no room
        // for a notice that would greet the next opening.
        if (this.state.open) this.set({ notice: `Could not open ${take.songName}, so the take was not replayed.` });
        return;
      }
      // A recording begun while the song opened would be cut off by the replay.
      if (store.state.recording || store.state.calibrating || takes.startingRecord) {
        this.set({ notice: '' });
        return;
      }
      this.set({ notice: '' });
      await takes.playTake(takeId);
    } finally {
      this.opening = null;
    }
  }

  /**
   * Loads a song by id for a replay, from its Library entry when there is one
   * (a link as a video, a file back from the service) and otherwise from the
   * service by the id the take carries. The drawer stays as it is.
   */
  private async openSong(id: string, name: string): Promise<'loaded' | 'failed' | 'superseded'> {
    await this.ready;
    const entry = this.entries.find((e) => e.id === id);
    // A removed entry leaves the take with the song's id, which says what it was.
    const videoId = entry ? (entry.source === 'youtube' ? entry.videoId : null) : id.startsWith('yt-') ? id.slice(3) : null;
    const { songs, store } = this.core;
    const load = isVideoId(videoId)
      ? songs.loadLink(`https://www.youtube.com/watch?v=${videoId}`)
      : songs.loadStored(id, entry?.fileName ?? entry?.title ?? name);
    // Both loads take their token before their first await.
    const own = songs.loadToken;
    await load;
    if (songs.loadToken !== own) return 'superseded';
    return store.state.song?.hash === id ? 'loaded' : 'failed';
  }

  /** Deletes one take (any song's) and refreshes the counts. */
  async deleteTake(takeId: string): Promise<void> {
    const take = this.state.takes.find((t) => t.id === takeId);
    if (!take) return;
    if (take.songHash === this.core.store.state.song?.hash) {
      await this.core.takes.deleteTake(takeId);
    } else {
      try {
        await (await this.core.takesReady).remove(takeId);
        this.core.store.setStatus('Take deleted.');
      } catch (error) {
        this.core.store.setStatus(`Could not delete the take: ${messageOf(error)}`, 'error');
      }
    }
    await this.refreshCounts();
  }

  /** Loads an upload that only the service holds. */
  async loadServiceSong(id: string): Promise<boolean> {
    const song = this.state.onService.find((s) => s.id === id);
    if (!song) return false;
    this.setOpen(false);
    return this.loadThen(song.id, false, () => this.core.songs.loadStored(song.id, song.name));
  }

  private async loadThen(id: string, play: boolean, load: () => Promise<void>): Promise<boolean> {
    await load();
    const loaded = this.core.store.state.song?.hash === id;
    if (loaded && play) this.core.playback.play();
    return loaded;
  }

  /** Starts the favorites playlist, from the top or from one entry. */
  async playFavorites(fromId?: string): Promise<void> {
    await this.ready;
    const ids = favoritesOf(this.entries).map((e) => e.id);
    const start = fromId !== undefined && ids.includes(fromId) ? fromId : ids[0];
    if (start === undefined) {
      this.core.store.setStatus('Star some songs first, then play the favorites.');
      return;
    }
    await this.goTo(start);
  }

  /** Plays the next favorite; says so at the end of the list. */
  async next(): Promise<void> {
    await this.step(1, 'That was the last favorite.');
  }

  /** Plays the favorite before this one. */
  async previous(): Promise<void> {
    await this.step(-1, 'This is the first favorite.');
  }

  private async step(by: -1 | 1, atEnd: string): Promise<void> {
    const ids = favoritesOf(this.entries).map((e) => e.id);
    const target = neighbour(ids, this.state.playlist.currentId, by);
    if (target === null) {
      this.core.store.setStatus(atEnd);
      return;
    }
    await this.goTo(target);
  }

  /** Makes `id` the playlist's song: loads it and plays it. */
  private async goTo(id: string): Promise<void> {
    this.expected = id;
    this.set({ playlist: { active: true, currentId: id } });
    try {
      await this.loadEntry(id, { play: true });
    } finally {
      // A later step may have taken over `expected`; only the last one clears.
      if (this.expected === id) {
        this.expected = null;
        // Another load won while this one was in flight, or this one failed.
        if (this.core.store.state.song?.hash !== id) this.stopPlaylist();
      }
    }
  }

  /** The song has ended: on to the next favorite when the playlist runs on. */
  songEnded(): void {
    const { playlist, autoAdvance } = this.state;
    if (!playlist.active || !autoAdvance) return;
    if (this.core.store.state.song?.hash !== playlist.currentId) return;
    const ids = favoritesOf(this.entries).map((e) => e.id);
    const target = advanceTarget(ids, playlist.currentId, playlist.active, autoAdvance);
    if (target === null) {
      this.core.store.setStatus('The favorites are finished.');
      return;
    }
    void this.goTo(target);
  }

  /** A different song became the one in use; the playlist ends unless it is its own. */
  private onSongChange(hash: string | null): void {
    const { playlist } = this.state;
    if (!playlist.active || this.expected !== null) return;
    // A Mic check borrows the song for a moment and puts it back.
    if (hash === MIC_CHECK_SONG_KEY) return;
    if (hash !== playlist.currentId) this.set({ playlist: { active: false, currentId: null } });
  }

  /** Ends the playlist; the song in use plays on. */
  stopPlaylist(): void {
    if (this.state.playlist.active) this.set({ playlist: { active: false, currentId: null } });
  }

  /** Turns moving on to the next favorite at a song's end on or off. */
  setAutoAdvance(on: boolean): void {
    this.core.settingsStore.set(AUTO_ADVANCE_KEY, on ? 'on' : 'off');
    this.set({ autoAdvance: on });
  }

  /** The favorites as the text of an export file; null when there are none. */
  exportText(): string | null {
    return favoritesOf(this.entries).length === 0 ? null : exportFavorites(this.entries);
  }

  /** Adds the favorites in an export file; answers with what to tell the singer. */
  async importText(text: string): Promise<string> {
    const parsed = parseFavorites(text);
    if (parsed.error !== null) {
      this.set({ notice: parsed.error });
      return parsed.error;
    }
    await this.refreshService();
    const known = new Set(this.entries.map((e) => e.id));
    const onService = new Set(this.state.onService.map((s) => s.id));
    const missing = parsed.songs.filter((s) => s.source === 'file' && !known.has(s.id) && !onService.has(s.id));
    await this.mutate(async (store) => {
      const work = new Map(this.entries.map((e) => [e.id, { ...e }]));
      let place = favoritesOf(this.entries).length;
      const touched = new Set<string>();
      for (const song of parsed.songs) {
        let entry = work.get(song.id);
        if (!entry) {
          entry = { ...entryAfterLoad(null, song, Date.now()), lastPlayedAt: null };
          work.set(song.id, entry);
          touched.add(song.id);
        }
        if (!entry.favorite) {
          entry.favorite = true;
          entry.order = place++;
          touched.add(song.id);
        }
      }
      await this.save(store, [...touched].map((id) => work.get(id)!));
    });
    const message = describeImport(parsed.songs.length, parsed.skipped, missing.length);
    this.set({ notice: message });
    void this.refreshService();
    return message;
  }

  /** Clears the line the last import, export or removal left. */
  clearNotice(): void {
    if (this.state.notice !== '') this.set({ notice: '' });
  }
}
