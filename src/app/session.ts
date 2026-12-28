/**
 * The Session owns every long-lived object of the practice loop (audio
 * engine, player, mic, tracker, recorder, take store, settings) and the
 * StateStore the UI reads. The UI never touches those objects; it calls the
 * intents here (loadSong, loadLink, play, chooseInput, calibrate,
 * toggleRecord, ...) and renders the state they leave behind. That is also
 * what makes the shell portable: a native window only has to call the same
 * intents (see "Built to become an app" in docs/ARCHITECTURE.md).
 *
 * This file is the facade. The work is done by controllers in
 * src/app/session/, one per concern, sharing a SessionCore that holds the
 * store, the parts and the settings: songs and transports (songs.ts),
 * playback and loop (playback.ts), the service and prepared audio
 * (prepare.ts), the Song reference card's recording of the song's sound
 * (song-reference.ts), the songs dropped together and analysed up front
 * (ingest.ts), the karaoke track from the service (stems.ts) and the mix of
 * its stems (mix.ts), the song search (search.ts), the Library and favorites
 * playlist (library.ts), the mic (input.ts), devices
 * and output (devices.ts), latency and calibration (latency.ts), takes
 * (takes.ts) and learning mode (scoring.ts: the practice mode and scoring
 * style, the phrases marked free, the live grade of each frame and the report
 * a take gets). Tracker frames reach the take
 * recorder and, graded in learning mode, the lane through a frame bus
 * (frame-bus.ts).
 *
 * The song comes from one of two transports (src/audio/transport.ts): the
 * audio Player for a dropped file, or a YouTubeTransport for a pasted link.
 * Exactly one is active, and everything that needs the song's position or
 * state (the lane, recording, loop A/B, the seek bar, the clock readout)
 * reads the active one; loading a file or a link swaps it once it is ready,
 * and a load that fails leaves the song in use as it was.
 *
 * A linked song has a second mode. When the person asks (or turns on the
 * automatic setting), the link is sent to the service, which fetches the
 * video's audio; the Session loads it into the audio Player, under the same
 * `yt-<id>` key the video's takes use, and makes the Player the active
 * transport. The embed stays on the page as a muted picture that an
 * EmbedFollower keeps in step (src/audio/embed-follower.ts). From then on the
 * song runs on the engine clock with the calibrated latency and no embed
 * offset, and takes recorded on it say so. Nothing is sent to the service for
 * a link without that request, and a newer load always wins over a preparation
 * still under way (the load token), as it does over a slower link.
 *
 * Browsers want a user gesture before they start audio or open a mic, so each
 * intent that needs one does it itself and is meant to be called straight from
 * a click or key handler. Song time is the master clock: tracker frames arrive
 * stamped with context time and are moved onto song time, minus the calibrated
 * round-trip latency (and, for a YouTube video, the embed offset), before they
 * reach the lane or a take. The maths for that is in the pure exports of
 * session/helpers.ts (frameToSongTime and friends), tested without any audio
 * and re-exported here. Importing this file touches no browser API.
 */
import type { Span } from '../analysis/free-phrases';
import type { MicTuning } from '../analysis/mic-tuning';
import type { MelodyRange } from '../analysis/test-melody';
import type { MonitorMode } from '../audio/mic';
import type { Transport } from '../audio/transport';
import type { DuetController } from '../duet/controller';
import type { EmbedHost } from '../audio/youtube-transport';
import type { LaneNote } from '../render/lane-geometry';
import type { SearchFilter, SearchResult } from '../search';
import { memoryLibraryStore, openLibraryStore } from './library';
import type { LibraryView } from './library-state';
import type { MixChoice } from './mix';
import { SessionCore } from './session/core';
import type { ProfilesController } from './session/profiles';
import type { RecordSongController } from './session/record-song';
import { buildParts } from './session/parts';
import type { ImportOutcome } from './session/settings';
import type { PanelLayout } from './panel-layout';
import type { UiChoices } from './ui-choices';
import type { DeviceLists, LaneSink, SessionOptions, SessionParts } from './session/types';
import { loadSettings } from './settings';
import type { PracticeMode, ScoringStyle, Settings } from './settings';
import { StateStore } from './state';
import { localStorageStore } from './storage';
import type { TakeFileKind } from './take-export';
import { memoryTakeStore, openTakeStore } from './takes';
import type { TakeSummary } from './takes';

export {
  DEFAULT_LOOP_S,
  FRAME_JITTER_S,
  firstFrameIndex,
  frameToSongTime,
  loopWithPoint,
  orderedFrameTime,
} from './session/helpers';
export { DUCKED_ORIGINAL_GAIN } from './session/takes';
export type { DeviceLists, LaneSink, SessionOptions, SessionParts } from './session/types';

/** Owns the practice loop's objects and turns UI intents into state. */
export class Session {
  /** The state the UI renders; subscribe to it for changes. */
  readonly store: StateStore;
  /** The audio objects, or null when this browser has no Web Audio. */
  readonly parts: SessionParts | null;

  private readonly core: SessionCore;
  private started = false;

  constructor(options: SessionOptions = {}) {
    this.store = options.store ?? new StateStore();
    const settingsStore = options.settings ?? localStorageStore();
    const settings = loadSettings(settingsStore);
    const takes = Promise.resolve(options.takes ?? openTakeStore()).catch(() => memoryTakeStore());
    const library = Promise.resolve(options.library ?? openLibraryStore()).catch(() => memoryLibraryStore());
    this.parts = buildParts(this.store, settings.clarityThreshold);
    this.core = new SessionCore({
      store: this.store,
      settingsStore,
      settings,
      parts: this.parts,
      takes,
      library,
      youtubeApi: options.youtubeApi,
      search: options.search,
    });
  }

  /** The settings as saved; changing the returned object changes nothing. */
  get settings(): Readonly<Settings> {
    return this.core.current;
  }

  /** The devices seen by the last refreshDevices(). */
  get deviceLists(): DeviceLists {
    return this.core.devices.deviceLists;
  }

  /** The second singer: names, colours, its mic and the turns (src/duet). */
  get duet(): DuetController {
    return this.core.duet;
  }

  /** The singer profiles: choose, add, rename, delete (src/app/profiles.ts). */
  get profiles(): ProfilesController {
    return this.core.profiles;
  }

  /** "Record a song" (session/record-song.ts). */
  get recordSong(): RecordSongController {
    return this.core.recordSong;
  }

  /** The active transport (audio player or YouTube); null without Web Audio. */
  get transport(): Transport | null {
    return this.core.songs.active;
  }

  /**
   * The take playing by itself under a video, or null; the end-to-end run
   * reads it to tell a take that gave way from one still playing.
   */
  get solo(): unknown {
    return this.core.takes.solo;
  }

  /** Hands the Session the lane it should scroll and feed. */
  attachLane(lane: LaneSink): void {
    this.core.lane = lane;
    lane.setTime(this.core.songs.currentPosition());
    lane.setKeyboard(this.core.current.keyboard);
    this.core.stems.syncLane();
    this.core.scoring.syncLane();
    this.core.keys.syncLane();
    this.core.backing.syncLane();
    this.core.duet.syncLane();
  }

  /**
   * Hands the Session the pane the YouTube player is built into. Without one a
   * pasted link is refused; null takes it away again.
   */
  attachEmbedHost(host: EmbedHost | null): void {
    this.core.songs.attachEmbedHost(host);
  }

  /**
   * Begins the per-frame loop that moves the lane and writes position, level
   * and tracker health, starts watching for devices coming and going, and
   * restores the saved output device. Safe to call twice.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.core.devices.start();
    this.core.loop.start();
  }

  /** Stops the loop, the device watch, the YouTube player and the mic. */
  dispose(): void {
    this.started = false;
    this.core.loop.stop();
    this.core.devices.stop();
    this.core.takes.stopSolo();
    this.core.stems.reset();
    this.core.recordSong.dispose();
    this.core.ingest.dispose();
    this.core.search.dispose();
    this.core.songs.dispose();
    this.core.input.dispose();
    this.core.duet.dispose();
  }

  /** Subscribes to device list changes; returns the unsubscribe function. */
  onDevices(cb: (devices: DeviceLists) => void): () => void {
    return this.core.devices.onDevices(cb);
  }

  /** Re-reads the input and output devices and tells the listeners. */
  refreshDevices(): Promise<DeviceLists> {
    return this.core.devices.refreshDevices();
  }

  // ---- Song and transport -------------------------------------------------

  /** Decodes and loads a dropped or picked audio file. */
  loadSong(file: File): Promise<void> {
    return this.core.songs.loadSong(file);
  }

  /**
   * Takes the audio files of a drop or a file choice: the first loads as the
   * song, each goes to the Library, and the service analyses them one at a
   * time. Files given while that runs join the end of the queue.
   */
  addSongs(files: readonly File[]): void {
    this.core.ingest.addFiles(files);
  }

  /** Clears the lines a finished drop left under the drop zone. */
  dismissIngest(): void {
    this.core.ingest.dismiss();
  }

  /** Loads a pasted YouTube link into the embedded player as the song. */
  loadLink(text: string): Promise<void> {
    return this.core.songs.loadLink(text);
  }

  /** Clears what the line under the link box said. */
  clearLinkNote(): void {
    this.core.songs.clearLinkNote();
  }

  /** Takes over the recording of the linked song that the service holds, and switches to it. */
  adoptRecording(): Promise<void> {
    // The capture holds the song until it has been handed to the service.
    if (this.core.capture.busy) return Promise.resolve();
    return this.core.prepare.adopt();
  }

  /**
   * The Song reference card's one button: arms the recording of the song's
   * sound for the first take.
   */
  getMelody(): Promise<void> {
    return this.core.songReference.getMelody();
  }

  /** "Not now" on the prompt: it stays away for this song this session. */
  declineReference(): void {
    this.core.songReference.notNow();
  }

  /** Turns 'Get the song reference automatically' on or off. */
  setAutoReference(on: boolean): void {
    this.core.songReference.setAutoReference(on);
  }

  /** True when this browser can share a tab with its sound. */
  get captureSupported(): boolean {
    return this.core.capture.supported;
  }

  /** Records the linked video's sound from this tab as it plays, opt-in. */
  startCapture(): Promise<void> {
    return this.core.capture.start();
  }

  /** Ends a capture early, once most of the video has been heard. */
  stopCapture(): Promise<void> {
    return this.core.capture.stop();
  }

  /** Asks the service again whether it runs, if it was found not to. */
  checkService(): void {
    this.core.prepare.checkService();
    this.core.stems.checkService();
  }

  /** Chooses the original, the karaoke track, or the track with a vocal guide. */
  setMix(choice: MixChoice): void {
    this.core.mix.setMix(choice);
  }

  /** Sets, and remembers, the original vocal's level in the guide mix (0..1). */
  setGuideLevel(level: number): void {
    this.core.mix.setGuideLevel(level);
  }

  /** Shows or hides the lane's piano keyboard view, remembering the choice. */
  setKeyboard(on: boolean): void {
    this.core.settings.setKeyboard(on);
  }

  /** Turns hover help popups on or off, remembering the choice. */
  setHoverHelp(on: boolean): void {
    this.core.settings.setHoverHelp(on);
  }

  /** Moves the song by whole semitones (-6..+6), kept for the song. */
  setKeyShift(semitones: number): void {
    this.core.keys.setShift(semitones);
  }

  /** One semitone up (1) or down (-1) from where the song is. */
  stepKey(by: 1 | -1): void {
    this.core.keys.step(by);
  }

  /** Takes the suggested key shift, if there is one. */
  useSuggestedKey(): void {
    this.core.keys.useSuggested();
  }

  /** Puts the song back in its own key. */
  resetKey(): void {
    this.core.keys.reset();
  }

  /** The loaded song's melody notes and name, for Save melody; null without notes. */
  melodyForExport(): {
    name: string;
    notes: readonly LaneNote[];
    backing?: readonly LaneNote[] | null;
  } | null {
    const notes = this.core.stems.melodyNotes();
    if (!notes) return null;
    const backing = this.core.backing.notesForExport();
    const name = this.core.parts?.player.info?.name ?? 'song';
    return backing ? { name, notes, backing } : { name, notes };
  }

  /** Shows or hides the backing notes (grey bars and keys) on the lane. */
  setBackingShown(on: boolean): void {
    this.core.backing.setShown(on);
  }

  /** Turns karaoke mode's note guide (a neutral nearest-note readout) on or off. */
  setNoteGuide(on: boolean): void {
    this.core.health.setNoteGuide(on);
  }

  // ---- Learning mode ------------------------------------------------------

  /**
   * Switches between karaoke (never judges) and learning (scores against the
   * original, tips on request); remembers it and sets the search chip to match.
   */
  setMode(mode: PracticeMode): void {
    this.core.scoring.setMode(mode);
  }

  /** Chooses learning mode's style: Strict (the melody) or Open (lenient, with freestyle). */
  setScoring(style: ScoringStyle): void {
    this.core.scoring.setScoring(style);
  }

  /**
   * Marks a phrase free (or not) from the report card and re-scores that take
   * in the style it was scored in; the marking is kept for the song.
   */
  setPhraseFree(takeId: string, span: Span, free: boolean): Promise<void> {
    return this.core.scoring.setPhraseFree(takeId, span, free);
  }

  /** Opens a take's report card (learning mode only shows it); null closes it. */
  showReport(takeId: string | null): void {
    this.core.scoring.showReport(takeId);
  }

  // ---- Finding a song -----------------------------------------------------

  /**
   * Searches for songs under the chip, or opens YouTube's own search in a new
   * tab when there is no key or the quota is spent; call it from the click.
   */
  searchSongs(text: string, filter?: SearchFilter): void {
    this.core.search.search(text, filter);
  }

  /** Searches for the original behind a karaoke video, as Originals. */
  findOriginal(video: Pick<SearchResult, 'title' | 'channel'>): void {
    this.core.search.findOriginal(video);
  }

  /**
   * Borrows a Library song's melody for the song in use, lined up by the
   * service, and remembers the choice.
   */
  useAsOriginal(songId: string): Promise<void> {
    return this.core.songReference.pick.choose(songId);
  }

  /** Drops the original remembered for the song in use. */
  forgetOriginal(): void {
    this.core.songReference.pick.forget();
  }

  /** Loads a search result as the song, as a pasted link would be. */
  pickResult(videoId: string): Promise<void> {
    return this.core.search.pick(videoId);
  }

  /** Chooses karaoke versions or originals for the next search. */
  setSearchFilter(filter: SearchFilter): void {
    this.core.search.setFilter(filter);
  }

  /** Shows or hides the search while a song is loaded. */
  setSearchOpen(open: boolean): void {
    this.core.search.setOpen(open);
  }

  /** Keeps the YouTube API key for searching ('' forgets it); false if it cannot be one. */
  setSearchKey(text: string): boolean {
    return this.core.search.setKey(text);
  }

  /** Plays, resuming the saved mic first if none is open. */
  play(): void {
    this.core.playback.play();
  }

  /** Pauses at the current position. */
  pause(): void {
    this.core.playback.pause();
  }

  /** Play when paused, pause when playing (or buffering, or in an ad). */
  togglePlay(): void {
    this.core.playback.togglePlay();
  }

  /** Stops, ending any recording, and returns to the start. */
  stop(): void {
    this.core.playback.stop();
  }

  /** Moves the playhead to `s` seconds; this ends a recording in progress. */
  seek(s: number): void {
    this.core.playback.seek(s);
  }

  /** Moves the playhead by `ds` seconds, negative for back. */
  nudge(ds: number): void {
    this.core.playback.nudge(ds);
  }

  /** Sets a loop from `a` to `b`, or clears it, or loops a short stretch. */
  toggleLoop(a?: number, b?: number): void {
    this.core.playback.toggleLoop(a, b);
  }

  /** Marks the loop's start (A) or end (B) at the current position. */
  setLoopPoint(which: 'a' | 'b'): void {
    this.core.playback.setLoopPoint(which);
  }

  // ---- Devices and latency ------------------------------------------------

  /** Opens a microphone (null or '' for the system default). */
  chooseInput(id: string | null): Promise<void> {
    return this.core.input.chooseInput(id);
  }

  /** Chooses headphones (raw mic) or speakers (echo cancelled mic). */
  setMonitor(mode: MonitorMode): Promise<void> {
    return this.core.input.setMonitor(mode);
  }

  /** Closes the microphone and the tracker, ending any recording first. */
  closeInput(): Promise<void> {
    return this.core.input.closeInput();
  }

  /** Sends the song to an output device (null or '' for the default). */
  chooseOutput(id: string | null): Promise<void> {
    return this.core.devices.chooseOutput(id);
  }

  /** Measures round-trip latency with chirps and stores it for this pair. */
  calibrate(): Promise<void> {
    return this.core.latency.calibrate();
  }

  /** The gate and bleed rules in force for the current mic and output. */
  get micTuning(): MicTuning {
    return this.core.health.tuning();
  }

  /** Runs the guided Mic check with the test melody in the chosen range. */
  startMicCheck(range: MelodyRange): Promise<void> {
    return this.core.micCheck.start(range);
  }

  /** Stops the Mic check, or the wait for its analysis. */
  cancelMicCheck(): void {
    this.core.micCheck.cancel();
  }

  /** Closes the Mic check's result card. */
  closeMicCheck(): void {
    this.core.micCheck.close();
  }

  /** Stores the Mic check's recommended values for this mic and output. */
  applyMicCheck(): void {
    this.core.micCheck.applySettings();
  }

  /** Returns this mic and output's tuning to the defaults. */
  resetMicTuning(): void {
    this.core.micCheck.resetSettings();
  }

  /** Sets, or with null clears, the latency for the current device pair. */
  setLatency(s: number | null): void {
    this.core.latency.setLatency(s);
  }

  /** Sets the extra delay applied while a YouTube video is the song. */
  setEmbedOffset(s: number): void {
    this.core.latency.setEmbedOffset(s);
  }

  /** Sets the clarity a frame needs to count as voiced (0..1). */
  setClarity(v: number): void {
    this.core.input.setClarity(v);
  }

  // ---- Library and favorites ----------------------------------------------

  /** Shows or hides the Library panel. */
  setLibraryOpen(open: boolean): void {
    this.core.library.setOpen(open);
  }

  /** Chooses between the whole Library and the favorites. */
  setLibraryView(view: LibraryView): void {
    this.core.library.setView(view);
  }

  /** Loads a Library entry as the song; true once it is the song. */
  loadLibraryEntry(id: string): Promise<boolean> {
    return this.core.library.loadEntry(id);
  }

  /** Loads a take's song and, in learning mode, shows the take's report. */
  openLibraryTake(songId: string, takeId: string): Promise<boolean> {
    return this.core.library.openTake(songId, takeId);
  }

  /** Replays a take from the Library (needs its song loaded). */
  replayLibraryTake(takeId: string): Promise<void> {
    return this.core.library.replayTake(takeId);
  }

  /** Deletes one take from the Library's list. */
  deleteLibraryTake(takeId: string): Promise<void> {
    return this.core.library.deleteTake(takeId);
  }

  /** Loads an upload that only the service holds. */
  loadServiceSong(id: string): Promise<boolean> {
    return this.core.library.loadServiceSong(id);
  }

  /** Stars a Library entry, or takes the star off. */
  toggleFavorite(id: string): Promise<void> {
    return this.core.library.toggleFavorite(id);
  }

  /** Moves a favorite one place up (-1) or down (+1). */
  moveFavorite(id: string, step: -1 | 1): Promise<void> {
    return this.core.library.moveFavorite(id, step);
  }

  /** Removes an entry from the Library; its takes are kept. */
  removeLibraryEntry(id: string): Promise<void> {
    return this.core.library.removeEntry(id);
  }

  /** Plays the favorites from the top, or from one entry. */
  playFavorites(fromId?: string): Promise<void> {
    return this.core.library.playFavorites(fromId);
  }

  /** Plays the next favorite. */
  nextFavorite(): Promise<void> {
    return this.core.library.next();
  }

  /** Plays the favorite before this one. */
  previousFavorite(): Promise<void> {
    return this.core.library.previous();
  }

  /** Ends the favorites playlist; the song plays on. */
  stopFavorites(): void {
    this.core.library.stopPlaylist();
  }

  /** Turns moving on to the next favorite at a song's end on or off. */
  setAutoAdvance(on: boolean): void {
    this.core.library.setAutoAdvance(on);
  }

  /** The favorites as a JSON file's text; null when there are none. */
  exportFavorites(): string | null {
    return this.core.library.exportText();
  }

  /** Adds the favorites in a JSON file's text; answers with what to tell. */
  importFavorites(text: string): Promise<string> {
    return this.core.library.importText(text);
  }

  // ---- Settings panel -----------------------------------------------------

  /** Keeps a new service address; false when the text is not an http(s) URL. */
  setServiceUrl(text: string): boolean {
    return this.core.settings.setServiceUrl(text);
  }

  /** Judges pitch modulo an octave, or not. */
  setOctaveInvariant(on: boolean): void {
    this.core.settings.setOctaveInvariant(on);
  }

  /** True when the service at the saved address answers its health check. */
  testService(): Promise<boolean> {
    return this.core.settings.testService();
  }

  /** The text of a settings file; the search key only when `includeKey`. */
  exportSettings(skin: string, includeKey: boolean, layout?: PanelLayout): string {
    return this.core.settings.exportText(skin, includeKey, layout);
  }

  /** Applies a settings file and says, in one sentence, what changed. */
  importSettings(text: string, skinIds: readonly string[], skin: string, layout?: PanelLayout): ImportOutcome {
    return this.core.settings.importText(text, skinIds, skin, layout);
  }

  /** Remembers some panel choices (the Library's All singers switch, ...). */
  setUiChoices(patch: Partial<UiChoices>): void {
    this.core.ui.set(patch);
  }

  /** Puts every setting back to its default; takes and the Library stay. */
  resetAllSettings(): boolean {
    return this.core.settings.resetAll();
  }

  // ---- Takes --------------------------------------------------------------

  /** Starts recording from here, or stops and saves the take in progress. */
  toggleRecord(): Promise<void> {
    return this.core.takes.toggleRecord();
  }

  /**
   * Plays a saved take under the song, or by itself under a video; `fromS`
   * (song time) starts it a moment before that point instead of at its start.
   */
  playTake(id: string, fromS?: number): Promise<void> {
    return this.core.takes.playTake(id, fromS);
  }

  /** A take as a WAV or JSON file to download; null if it cannot be read. */
  exportTake(id: string, kind: TakeFileKind): Promise<{ blob: Blob; name: string } | null> {
    return this.core.takes.exportFile(id, kind);
  }

  /** Summaries of the saved takes of every song, newest first (no payloads). */
  async listAllTakes(): Promise<TakeSummary[]> {
    return (await this.core.takesReady).list();
  }

  /** Stops the take, restores the song's level and pauses. */
  stopTake(): void {
    this.core.takes.stopTake();
  }

  /** Deletes a take from storage. */
  deleteTake(id: string): Promise<void> {
    return this.core.takes.deleteTake(id);
  }
}
