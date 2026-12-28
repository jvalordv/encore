/**
 * What the line under the YouTube link box says: that a link is loading, or why
 * it did not load, with the way on when the video's owner blocks playing it
 * outside YouTube (open it there, or record its sound here). The status line at
 * the bottom of the window says the same, but it is far from the box, so a
 * refused link there alone reads as a Load button that does nothing. This is
 * the pure half: the slice the Session writes (session/songs.ts) and the words
 * the panel draws (panels/link-note.ts).
 */

/** What became of the last link: nothing to say, on its way, or refused. */
export interface LinkNote {
  phase: 'idle' | 'loading' | 'failed';
  /** The link as given, trimmed; a change of the box away from it clears this. */
  text: string;
  /** Why it failed, in plain words; '' otherwise. */
  reason: string;
  /** The video, when the failure is that it may not play outside YouTube. */
  blockedId: string | null;
}

/** The slice with nothing to say. */
export function initialLinkNote(): LinkNote {
  return { phase: 'idle', text: '', reason: '', blockedId: null };
}

/** Said for text that is no YouTube link at all. */
export const NOT_A_LINK = 'That does not look like a YouTube link.';
/** Said for a YouTube address that names no single video. */
export const NOT_A_VIDEO =
  'That is not a link to one video (it is a search, channel or playlist address). ' +
  'Open the video and copy its address.';

/** YouTube pages that list videos rather than play one. */
const LISTING =
  /^(?:https?:\/\/)?(?:(?:www|m|music)\.)?youtube\.com(?:\/(?:results|playlist|channel|c|user|feed|hashtag)(?=[/?#]|$)|\/@|\/?(?:[?#]|$))/i;

/** Why a pasted text is not a link the app can load. */
export function describeBadLink(text: string): string {
  return LISTING.test(text.trim()) ? NOT_A_VIDEO : NOT_A_LINK;
}

/** The address of a video on YouTube itself, built from its id alone. */
export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/** What the panel draws under the link box. */
export interface LinkNoteView {
  visible: boolean;
  message: string;
  kind: 'info' | 'error';
  /** Where "Open on YouTube" goes, or null when the two buttons are not offered. */
  openUrl: string | null;
}

/** The words for a slice. */
export function linkNoteView(note: LinkNote): LinkNoteView {
  if (note.phase === 'idle') return { visible: false, message: '', kind: 'info', openUrl: null };
  if (note.phase === 'loading') {
    return { visible: true, message: 'Loading the video…', kind: 'info', openUrl: null };
  }
  if (note.blockedId === null) {
    return { visible: true, message: note.reason, kind: 'error', openUrl: null };
  }
  return {
    visible: true,
    message: `${note.reason} You can record its sound here instead.`,
    kind: 'error',
    openUrl: watchUrl(note.blockedId),
  };
}
