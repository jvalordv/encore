/**
 * "Record a song", under the drop zone: the button that opens a small recorder
 * (where to record from, a name, the length and a level while it records, Stop
 * and save, Cancel) and the recordings still being saved or not saved yet, with
 * "Save WAV" and "Try again". It draws `state.recordSong` and the remembered
 * source and input, and passes the presses to the controller
 * (session/record-song.ts). The level meter only shows that sound is arriving
 * and when it is too loud to record cleanly; nothing here judges a singer.
 * Leaving the page while a recording is held asks first, since it would be
 * lost.
 */
import { downloadBlob } from '../download';
import {
  holdsRecording,
  isRecordingSong,
  RECORD_SOURCE_IDS,
  RECORD_SOURCES,
  SERVICE_DOWN,
  TOO_LOUD,
} from '../record-song';
import type { HeldRecording, RecordSource } from '../record-song';
import type { Session } from '../session';
import { formatClock } from '../state';
import type { AppState, StateStore } from '../state';
import type { MountPanel } from './panel';

/** What the panel needs: the state, the recorder and the button that opens it. */
export interface RecordSongPanelDeps {
  store: StateStore;
  session: Pick<Session, 'recordSong' | 'deviceLists' | 'onDevices'>;
  toggle: HTMLButtonElement;
}

/** Builds the recorder into `host`; the returned function takes it down. */
export const mountRecordSongPanel: MountPanel<RecordSongPanelDeps> = (host, { store, session, toggle }) => {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  const cleanups: Array<() => void> = [];
  const listen = (target: EventTarget, type: string, handler: (event: Event) => void): void => {
    target.addEventListener(type, handler);
    cleanups.push(() => target.removeEventListener(type, handler));
  };
  const make = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    testid: string,
    className = '',
  ): HTMLElementTagNameMap[K] => {
    const el = doc.createElement(tag);
    el.dataset.testid = testid;
    el.className = className;
    return el;
  };
  const button = (testid: string, label: string, help: string, press: () => void): HTMLButtonElement => {
    const el = make('button', testid, 'compact');
    el.type = 'button';
    el.textContent = label;
    el.dataset.help = help;
    listen(el, 'click', press);
    return el;
  };

  const fieldLabel = (target: string, text: string): HTMLLabelElement => {
    const el = doc.createElement('label');
    el.className = 'field';
    el.htmlFor = target;
    el.textContent = text;
    return el;
  };
  const picker = (testid: string, help: string): HTMLSelectElement => {
    const el = make('select', testid);
    el.id = testid;
    el.dataset.help = help;
    return el;
  };

  const form = make('div', 'record-song-form', 'record-song-form');
  const source = picker('record-song-source', 'Where the sound of the song comes from');
  source.append(...RECORD_SOURCE_IDS.map((id) => new Option(RECORD_SOURCES[id].label, id)));
  const inputField = make('div', 'record-song-input-field', 'record-song-input-field');
  const input = picker('record-song-input', 'Which microphone or line input to record; the singing mic stays as it is');
  inputField.append(fieldLabel(input.id, 'Input to record'), input);
  const hint = make('p', 'record-song-hint', 'song-meta');
  const label = fieldLabel('record-song-name', 'Name of the song');
  const name = make('input', 'record-song-name');
  name.id = 'record-song-name';
  name.type = 'text';
  name.required = true;
  name.autocomplete = 'off';

  const live = make('div', 'record-song-live', 'record-song-live');
  const elapsed = make('span', 'record-song-elapsed', 'time');
  const meter = make('div', 'record-song-level', 'meter');
  meter.setAttribute('role', 'meter');
  meter.setAttribute('aria-label', 'Sound arriving');
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', '1');
  const fill = doc.createElement('div');
  fill.className = 'meter-fill';
  meter.append(fill);
  const clip = make('p', 'record-song-clip', 'song-meta');
  clip.setAttribute('role', 'status');
  live.append(elapsed, meter, clip);

  const serviceNote = make('p', 'record-song-service', 'song-meta');
  serviceNote.setAttribute('role', 'status');

  const start = button('record-song-start', '', '', () => void session.recordSong.start(name.value));
  const stop = button('record-song-stop', 'Stop and save', 'Stop recording and add the song to the Library', () =>
    void session.recordSong.stop(),
  );
  const cancel = button('record-song-cancel', 'Cancel', 'Close the recorder; a recording under way is thrown away', () =>
    void session.recordSong.cancel(),
  );
  const row = doc.createElement('div');
  row.className = 'button-row';
  row.append(start, stop, cancel);
  form.append(fieldLabel(source.id, 'Record from'), source, inputField, hint, label, name, serviceNote, live, row);

  const note = make('p', 'record-song-note', 'song-meta');
  note.setAttribute('role', 'status');
  const held = make('ul', 'record-song-held', 'record-song-held song-meta');
  host.append(form, note, held);

  listen(name, 'keydown', (event) => {
    if ((event as KeyboardEvent).key !== 'Enter') return;
    event.preventDefault();
    void session.recordSong.start(name.value);
  });
  listen(source, 'change', () => session.recordSong.choose({ recordSource: source.value as RecordSource }));
  listen(input, 'change', () => session.recordSong.choose({ recordInput: input.value || null }));
  listen(toggle, 'click', () => {
    if (store.state.recordSong.open) session.recordSong.close();
    else session.recordSong.open();
  });
  if (view) {
    listen(view, 'beforeunload', (event) => {
      if (holdsRecording(store.state.recordSong)) event.preventDefault();
    });
  }

  function heldItem(recording: HeldRecording): HTMLLIElement {
    const item = doc.createElement('li');
    const text = doc.createElement('p');
    text.textContent =
      recording.phase === 'saving'
        ? `Saving "${recording.title}"…`
        : `"${recording.title}" is not saved yet: ${recording.reason}`;
    item.append(text);
    if (recording.phase === 'unsaved') {
      const actions = doc.createElement('div');
      actions.className = 'button-row';
      const action = (testid: string, label: string, help: string, press: () => void): void => {
        const el = make('button', testid, 'compact');
        el.type = 'button';
        el.textContent = label;
        el.dataset.help = help;
        // Dropped with the item when the list is redrawn.
        el.addEventListener('click', press);
        actions.append(el);
      };
      action('record-song-save-wav', 'Save WAV', 'Download the recording to your computer', () => {
        const file = session.recordSong.file(recording.id);
        if (file) downloadBlob(doc, file, file.name);
      });
      action('record-song-retry', 'Try again', 'Send the recording to the service again', () =>
        void session.recordSong.retry(recording.id),
      );
      item.append(actions);
    }
    return item;
  }

  let wasOpen = false;
  let wasRecording = false;
  let heldShown: HeldRecording[] = [];
  let heldCount = 0;

  let inputsShown = '';
  // The inputs by name, with the singing mic first as the one followed unless
  // another is picked. An input that has gone shows as that first entry.
  function drawInputs(state: AppState): void {
    const known = session.deviceLists.inputs.filter((d) => d.deviceId !== '');
    const singing = state.input.open ? state.input.label : '';
    const picked = known.find((d) => d.deviceId === state.ui.recordInput)?.deviceId ?? '';
    // The mic's state changes many times a second; the list is rebuilt only
    // when what it shows does, so it stays open under the pointer.
    const shown = JSON.stringify([singing, picked, known]);
    if (shown === inputsShown) return;
    inputsShown = shown;
    input.replaceChildren(
      new Option(singing ? `Same as the singing mic (${singing})` : 'Same as the singing mic', ''),
      ...known.map((d, i) => new Option(d.label || `Input ${i + 1}`, d.deviceId)),
    );
    input.value = picked;
  }

  function drawSource(state: AppState): void {
    const id = state.ui.recordSource;
    const words = RECORD_SOURCES[id];
    source.value = id;
    inputField.hidden = id !== 'mic';
    if (hint.textContent !== words.hint) hint.textContent = words.hint;
    start.textContent = words.start;
    start.dataset.help = words.startHelp;
  }

  function render(state: AppState): void {
    const record = state.recordSong;
    const recording = record.phase === 'recording';
    const busy = isRecordingSong(record);
    host.hidden = !record.open;
    toggle.setAttribute('aria-expanded', String(record.open));
    name.disabled = busy;
    source.disabled = busy;
    input.disabled = busy;
    const tooLoud = recording && record.clipping;
    const loudLine = tooLoud ? TOO_LOUD : '';
    if (clip.textContent !== loudLine) clip.textContent = loudLine;
    fill.dataset.zone = tooLoud ? 'clip' : '';
    const downLine = record.serviceDown ? SERVICE_DOWN : '';
    if (serviceNote.textContent !== downLine) serviceNote.textContent = downLine;
    serviceNote.hidden = downLine === '';
    start.hidden = busy;
    stop.hidden = !recording;
    live.hidden = !recording;
    elapsed.textContent = formatClock(record.elapsedS);
    fill.style.width = `${Math.round(record.level * 100)}%`;
    meter.setAttribute('aria-valuenow', record.level.toFixed(2));
    if (note.textContent !== record.note) note.textContent = record.note;
    note.dataset.kind = record.noteKind;
    note.hidden = record.note === '';
    // Redrawn only when the list changes, so a button is not replaced under
    // the pointer by the level meter's updates.
    if (record.held !== heldShown) {
      heldShown = record.held;
      held.replaceChildren(...record.held.map(heldItem));
    }
    held.hidden = record.held.length === 0;
    if (record.open && !wasOpen) {
      host.scrollIntoView?.({ block: 'nearest' });
      if (!busy) name.focus();
    }
    // Emptied once a recording has been taken, ready for the next song.
    if (record.held.length > heldCount || !record.open) name.value = '';
    heldCount = record.held.length;
    wasOpen = record.open;
    // In a short window Stop and save sits below the panel's fold.
    if (recording && !wasRecording) row.scrollIntoView?.({ block: 'nearest' });
    wasRecording = recording;
  }

  cleanups.push(
    store.subscribe((state, changed) => {
      if (changed.has('ui')) drawSource(state);
      if (changed.has('ui') || changed.has('input')) drawInputs(state);
      if (changed.has('recordSong')) render(state);
    }),
    session.onDevices(() => drawInputs(store.state)),
  );
  drawSource(store.state);
  drawInputs(store.state);
  render(store.state);

  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    host.replaceChildren();
  };
};
