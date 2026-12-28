/**
 * The line under the YouTube link box: that the link is loading, or why it did
 * not load, and for a video that may not play outside YouTube the two ways on,
 * "Open on YouTube" and "Record it". Everything drawn comes from
 * `linkNoteView` (src/app/link-note.ts), a function of `state.linkNote`.
 * Changing the text of the box clears the line.
 */
import { linkNoteView } from '../link-note';
import type { Session } from '../session';
import type { AppState, StateStore } from '../state';
import type { MountPanel } from './panel';

/** What the panel needs: the state, the two intents and the link box. */
export interface LinkNotePanelDeps {
  store: StateStore;
  session: Pick<Session, 'clearLinkNote' | 'recordSong'>;
  input: HTMLInputElement;
}

/** Builds the line into `host`; the returned function takes it down. */
export const mountLinkNotePanel: MountPanel<LinkNotePanelDeps> = (host, { store, session, input }) => {
  const doc = host.ownerDocument;
  const cleanups: Array<() => void> = [];

  const message = doc.createElement('p');
  message.className = 'link-note-text';
  message.dataset.testid = 'link-note-text';
  message.setAttribute('role', 'status');
  const actions = doc.createElement('div');
  actions.className = 'button-row';
  const button = (testid: string, label: string, help: string, press: () => void): void => {
    const el = doc.createElement('button');
    el.type = 'button';
    el.className = 'compact';
    el.dataset.testid = testid;
    el.dataset.help = help;
    el.textContent = label;
    el.addEventListener('click', press);
    cleanups.push(() => el.removeEventListener('click', press));
    actions.append(el);
  };
  button('link-open', 'Open on YouTube', 'Open this video in a new tab', () => {
    const url = linkNoteView(store.state.linkNote).openUrl;
    if (url) doc.defaultView?.open(url, '_blank', 'noopener,noreferrer');
  });
  button('link-record', 'Record it', 'Play it and record its sound here', () => {
    session.recordSong.open();
    // Already open, the recorder would not take the focus by itself.
    doc.getElementById('record-song-name')?.focus();
  });
  host.append(message, actions);

  function render(state: AppState): void {
    const view = linkNoteView(state.linkNote);
    host.hidden = !view.visible;
    host.dataset.kind = view.kind;
    if (message.textContent !== view.message) message.textContent = view.message;
    actions.hidden = view.openUrl === null;
  }

  const onInput = (event: Event): void => {
    const { phase, text } = store.state.linkNote;
    if (phase === 'idle' || input.value.trim() === text) return;
    // A paste that loads the link is followed by this event for the same text,
    // which may have landed among what was already in the box.
    if ((event as InputEvent).inputType === 'insertFromPaste' && input.value.includes(text)) return;
    session.clearLinkNote();
  };
  input.addEventListener('input', onInput);
  cleanups.push(() => input.removeEventListener('input', onInput));
  cleanups.push(
    store.subscribe((state, changed) => {
      if (changed.has('linkNote')) render(state);
    }),
  );
  render(store.state);

  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    host.replaceChildren();
  };
};
