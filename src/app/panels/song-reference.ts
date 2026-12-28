/**
 * The song panel's Song reference card, for a YouTube song or a file the
 * service holds: what Encore has for the song (the melody and the key, and
 * where each came from), what that means for learning mode, and the ways to
 * get more. One, offered for both, is a picker that borrows the melody of
 * another song in the Library. For a YouTube song the button is
 * "Get the melody"; in learning mode, for a song with no melody, the card
 * opens with a prompt in its place ("Get the melody so learning mode can
 * score you?", Not now, and "Do this for every song", which is the Settings
 * switch, applied when Get the melody is pressed with it ticked). Getting the
 * melody arms the recording of the song's sound for the first take. Everything
 * drawn comes from `describeSongReference` (src/app/song-reference.ts); the
 * panel only draws it and calls the Session's intents.
 */
import { originalQueryFor } from '../learning';
import { FORGET_LABEL, PICK_HELP, PICK_PLACEHOLDER, USE_LABEL } from '../reference-pick';
import type { PickerView } from '../reference-pick';
import type { Session } from '../session';
import {
  EVERY_SONG_LABEL,
  GET_MELODY_LABEL,
  NOT_NOW_LABEL,
  STOP_RECORDING_LABEL,
  describeSongReference,
  titleLooksKaraoke,
} from '../song-reference';
import type { AppState, StateStore } from '../state';
import type { MountPanel } from './panel';

/** What the panel needs: the state to draw and the intents it calls. */
export interface SongReferencePanelDeps {
  store: StateStore;
  session: Pick<
    Session,
    | 'getMelody'
    | 'declineReference'
    | 'setAutoReference'
    | 'stopCapture'
    | 'captureSupported'
    | 'settings'
    | 'useAsOriginal'
    | 'forgetOriginal'
  >;
}

/** The keys of the state the card is drawn from. */
const WATCHED: ReadonlyArray<keyof AppState> = [
  'prepare',
  'capture',
  'reference',
  'key',
  'align',
  'mode',
  'songRef',
  'settingsRev',
  'takes',
  'song',
  'pickedResult',
  'library',
  'ui',
  'karaoke',
];

/** Builds the card into `host`; the returned function takes it down. */
export const mountSongReferencePanel: MountPanel<SongReferencePanelDeps> = (host, { store, session }) => {
  const doc = host.ownerDocument;
  const cleanups: Array<() => void> = [];

  function make<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    testid: string,
    className = '',
  ): HTMLElementTagNameMap[K] {
    const el = doc.createElement(tag);
    el.dataset.testid = testid;
    if (className) el.className = className;
    return el;
  }
  function button(testid: string, text: string, onClick: () => void): HTMLButtonElement {
    const el = make('button', testid);
    el.type = 'button';
    el.textContent = text;
    el.addEventListener('click', onClick);
    cleanups.push(() => el.removeEventListener('click', onClick));
    return el;
  }

  const title = doc.createElement('h3');
  title.className = 'group-title';
  title.textContent = 'Song reference';
  title.dataset.testid = 'reference-title';
  // What the card means for learning mode is the title's help, not a line of
  // its own; it is empty in karaoke mode, so no (i) shows there.
  title.dataset.info = '';
  // Where focus goes when the prompt's button that held it goes away.
  title.tabIndex = -1;
  const facts = make('ul', 'reference-facts', 'reference-facts song-meta');
  const melody = doc.createElement('li');
  melody.dataset.testid = 'reference-melody';
  const key = doc.createElement('li');
  key.dataset.testid = 'reference-key';
  facts.append(melody, key);

  // The prompt: the question, its two answers and the setting it can turn on.
  const prompt = make('div', 'reference-prompt', 'reference-prompt');
  prompt.setAttribute('role', 'group');
  prompt.setAttribute('aria-label', 'Get the melody?');
  const promptText = make('p', 'reference-prompt-text');
  promptText.setAttribute('role', 'status');
  const everyLabel = doc.createElement('label');
  everyLabel.className = 'check';
  const every = make('input', 'reference-every-song');
  every.type = 'checkbox';
  // The tick only says what Get the melody should remember; nothing is
  // recorded until that button is pressed.
  const promptGet = button('reference-prompt-get', GET_MELODY_LABEL, () => {
    title.focus();
    if (every.checked && !session.settings.autoReference) session.setAutoReference(true);
    void session.getMelody();
  });
  const promptLater = button('reference-not-now', NOT_NOW_LABEL, () => {
    title.focus();
    session.declineReference();
  });
  const everyText = doc.createElement('span');
  everyText.textContent = EVERY_SONG_LABEL;
  everyLabel.append(every, everyText);
  prompt.append(promptText, promptGet, promptLater, everyLabel);

  const get = button('reference-get', GET_MELODY_LABEL, () => void session.getMelody());
  const stop = button('reference-stop', STOP_RECORDING_LABEL, () => void session.stopCapture());
  const steps = make('ul', 'reference-steps', 'prepare-steps song-meta');
  const note = make('p', 'reference-note', 'song-meta');
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');
  const hint = make('p', 'reference-hint', 'song-meta');

  // Borrowing another song's melody.
  const pick = make('div', 'reference-pick', 'reference-pick');
  const pickLabel = doc.createElement('label');
  pickLabel.className = 'field';
  pickLabel.htmlFor = 'reference-original';
  const original = make('select', 'reference-original');
  original.id = 'reference-original';
  original.dataset.help = PICK_HELP;
  const use = button('reference-use', USE_LABEL, () => {
    if (original.value !== '') void session.useAsOriginal(original.value);
  });
  use.dataset.help = PICK_HELP;
  // The button goes away with the choice, so the focus is put somewhere first.
  const forget = button('reference-forget', FORGET_LABEL, () => {
    original.focus();
    session.forgetOriginal();
  });
  const none = make('p', 'reference-no-originals', 'song-meta');
  const pickNote = make('p', 'reference-pick-note', 'song-meta');
  pickNote.setAttribute('role', 'status');
  pick.append(pickLabel, original, use, forget, none, pickNote);

  host.append(title, facts, prompt, get, stop, steps, note, hint, pick);

  const setText = (el: HTMLElement, text: string): void => {
    if (el.textContent !== text) el.textContent = text;
  };
  let stepsSignature = '';
  let promptShown = false;

  let inUse: readonly string[] = [];
  let optionsSignature = '';
  let shownChoice = '';
  const syncUse = (): void => {
    use.disabled = original.value === '' || inUse.includes(original.value);
  };
  original.addEventListener('change', syncUse);
  cleanups.push(() => original.removeEventListener('change', syncUse));

  function renderPicker(view: PickerView): void {
    setText(pickLabel, view.label);
    const signature = view.options.map((o) => `${o.id}\n${o.title}`).join('\n');
    const rebuilt = signature !== optionsSignature || original.options.length === 0;
    // What the singer has picked and not yet used survives a redraw.
    const held = original.value;
    if (rebuilt) {
      optionsSignature = signature;
      original.replaceChildren(
        ...[{ id: '', title: PICK_PLACEHOLDER }, ...view.options].map(({ id, title: text }) => {
          const option = doc.createElement('option');
          option.value = id;
          option.textContent = text;
          return option;
        }),
      );
    }
    if (view.chosen !== shownChoice) original.value = view.chosen;
    else if (rebuilt) original.value = view.options.some((o) => o.id === held) ? held : view.chosen;
    shownChoice = view.chosen;
    inUse = view.inUse;
    syncUse();
    const empty = view.empty !== '';
    pickLabel.hidden = empty;
    original.hidden = empty;
    use.hidden = empty;
    forget.hidden = !view.forget;
    setText(none, view.empty);
    none.hidden = !empty;
    setText(pickNote, view.note);
    pickNote.hidden = view.note === '';
  }

  function render(state: AppState): void {
    const query = originalQueryFor(state);
    const view = describeSongReference({
      prepare: state.prepare,
      capture: state.capture,
      reference: state.reference,
      key: state.key,
      align: state.align,
      mode: state.mode,
      autoReference: session.settings.autoReference,
      songRef: state.songRef,
      titleKaraoke: titleLooksKaraoke(query.title, query.channel),
      takes: state.takes,
      captureSupported: session.captureSupported,
      songId: state.song?.hash ?? null,
      library: state.library.entries,
      originals: state.ui.originals,
      karaoke: state.karaoke,
    });
    host.hidden = !view.visible;
    host.dataset.phase = state.prepare.phase;
    host.dataset.melody = view.melodySource;
    host.dataset.key = view.keySource;
    host.dataset.armed = String(state.songRef.armed);
    setText(melody, view.melody);
    setText(key, view.key);
    title.dataset.help = view.meaning;

    prompt.hidden = !view.prompt.shown;
    setText(promptText, view.prompt.text);
    // The box starts from the setting each time the prompt opens, and is the
    // singer's own tick while it stays open.
    if (view.prompt.shown && !promptShown) every.checked = view.prompt.auto;
    promptShown = view.prompt.shown;

    get.hidden = !view.button.shown;
    get.disabled = view.button.disabled;
    get.dataset.help = view.button.title;
    setText(get, view.button.label);
    stop.hidden = !view.stop.shown;
    stop.disabled = view.stop.disabled;

    // Rebuilt only when a line changed, so a poll that repeats itself leaves
    // the list alone.
    const signature = view.lines.join('\n');
    if (signature !== stepsSignature) {
      stepsSignature = signature;
      steps.replaceChildren(
        ...view.lines.map((line) => {
          const item = doc.createElement('li');
          item.textContent = line;
          return item;
        }),
      );
    }
    steps.hidden = view.lines.length === 0;
    setText(note, view.note);
    note.hidden = view.note === '';
    setText(hint, view.hint);
    hint.hidden = view.hint === '';
    renderPicker(view.picker);
  }

  cleanups.push(
    store.subscribe((state, changed) => {
      if (WATCHED.some((k) => changed.has(k))) render(state);
    }),
  );
  render(store.state);

  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    host.replaceChildren();
  };
};
