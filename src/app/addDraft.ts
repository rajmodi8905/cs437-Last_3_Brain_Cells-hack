// What is on Add and not saved yet (SPEC S17). The app holds it for as long as it is open, not the
// screen: a save, a capture or a folder goes on while the student looks at something else, and
// what it leaves is on Add when they come back. Every change also updates the copy that the next
// page finds if this one closes (see unsavedNote.ts).

import { fileProblem, sameFile } from './fileCheck';
import { folderName, sortFolder, type SkippedFile } from './folderFiles';
import type { SharedDraft } from './shareTarget';
import {
  UnsavedCopy,
  type ChosenFile,
  type Tab,
  type UnsavedNote,
  type Words,
} from './unsavedNote';

/**
 * What one added folder brought in, shown as a summary above the file list. The summary is
 * worked out again from the files of that folder still selected, so removing them keeps it
 * true, and removing all of them removes the summary and its skipped files with it.
 */
export interface FolderNote {
  id: number;
  name?: string;
  ready: File[];
  skipped: SkippedFile[];
  overLimit: number;
  truncated: boolean;
}
/** What a link or a share brings to Add. */
export interface Offer extends SharedDraft {
  source: 'link' | 'share';
  /** Only the start of a link's text fits in a note. */
  truncated?: boolean;
}
/** What comes from a page that closed before it was saved. */
interface Earlier {
  /** The tabs with something that was typed or captured there. */
  started: Tab[];
  /** The files chosen there and not chosen again since. */
  files: ChosenFile[];
}
/** Said about what has just come to a tab, for as long as it is there. */
interface Notice {
  text: string;
  /** Without one, it is about nothing here. */
  tab?: Tab;
}
export interface AddState {
  words: Words;
  files: File[];
  /** Those of them that the running save has put in the library so far. */
  saved: File[];
  folderNotes: FolderNote[];
  shareNotice?: Notice;
  linkNotice: string;
  /** What a link or a share filled in, by tab. Not the student's own until changed or saved. */
  filled: { [tab in Tab]?: Offer };
  earlier?: Earlier;
  /** A save is running. */
  busy: boolean;
  /** The text of a webpage or a snapshot is being read. */
  capturing: boolean;
  /** A folder is being read. */
  reading: boolean;
  error: string;
}

const TABS = ['file', 'note', 'webpage'] as const;
export const TITLE = { file: 'fileTitle', note: 'title', webpage: 'pageTitle' } as const;
/** What a tab holds when there is nothing on it. No field belongs to two of them. */
export const EMPTY = {
  file: { fileTitle: '' },
  note: { title: '', text: '' },
  webpage: { url: '', pageTitle: '', pageText: '', captured: undefined, captureNotice: '' },
};

/** Something is typed or captured on this tab. */
function written({ fileTitle, title, text, url, pageTitle, pageText }: Words, tab: Tab) {
  const fields = { file: [fileTitle], note: [title, text], webpage: [url, pageTitle, pageText] };
  return fields[tab].some((value) => value.trim());
}
/** The tabs with something on them, the open one first. */
export const inUse = (words: Words, files: File[]) =>
  [words.tab, ...TABS.filter((tab) => tab !== words.tab)].filter(
    (tab) => (tab === 'file' && files.length > 0) || written(words, tab),
  );
/** Opens another tab when there is nothing to see on this one. `missing` files are named on any. */
export const openTab = (words: Words, files: File[], missing: ChosenFile[]): Words => ({
  ...words,
  tab: inUse(words, files)[0] ?? (missing.length ? 'file' : words.tab),
});

/** What a link or a share fills in on its tab. Shared files bring no title and no text. */
function wordsOf({ tab, title, text, url }: Offer): Partial<Words> {
  if (tab === 'file') return EMPTY.file;
  if (tab === 'note') return { title, text };
  return { ...EMPTY.webpage, url, pageTitle: title, pageText: text };
}
/** This tab is as a link or a share filled it in. */
function untouched({ words, files, filled }: AddState, tab: Tab) {
  const offer = filled[tab];
  if (!offer) return false;
  const came = wordsOf(offer);
  const same = (Object.keys(came) as (keyof Words)[]).every((name) => words[name] === came[name]);
  if (tab !== 'file') return same;
  return same && files.length === offer.files.length && files.every((f) => offer.files.includes(f));
}

/** What is left on Add if the running save stops now: all but the files it has saved. */
export function unsaved({ words, files, saved }: AddState) {
  if (!saved.length) return { words, files };
  // A title typed before there were several files was for the first one.
  return {
    words: { ...words, ...EMPTY.file },
    files: files.filter((file) => !saved.includes(file)),
  };
}

/** What the browser keeps for the next page, or nothing if there is nothing to keep. */
function noteOf(state: AddState): UnsavedNote | undefined {
  const left = unsaved(state);
  const words = { ...left.words };
  let { files } = left;
  for (const tab of TABS) {
    if (!untouched(state, tab)) continue;
    Object.assign(words, EMPTY[tab]);
    if (tab === 'file') files = [];
  }
  // A file that cannot be saved is not worth choosing again.
  const chosen = files.filter((file) => !fileProblem(file));
  // The title is for a single file, and stays with it.
  const title = chosen.length === 1 ? words.fileTitle : '';
  if (chosen.length) words.fileTitle = '';
  const all = chosen.map(({ name, size }): ChosenFile => ({ name, size, title }));
  all.push(...(state.earlier?.files ?? []));
  return all.length || inUse(words, []).length ? { ...words, files: all } : undefined;
}

/** Lets go of what a change has made untrue. */
function settled(state: AddState): AddState {
  const { words, files, earlier, shareNotice } = state;
  // The student has cleared what it is about, or saved it.
  const gone = (tab?: Tab) => !!tab && !inUse(words, files).includes(tab);
  return {
    ...state,
    linkNotice: gone('note') ? '' : state.linkNotice,
    shareNotice: gone(shareNotice?.tab) ? undefined : shareNotice,
    // What is written on an emptied tab next was not started earlier.
    earlier: earlier && {
      ...earlier,
      started: earlier.started.filter((tab) => written(words, tab)),
    },
  };
}

/** What changes when these files come to Files, beside those that are there. */
function withFiles(
  { words, earlier }: Pick<AddState, 'words' | 'earlier'>,
  added: File[],
  there: File[] = [],
) {
  const files = [...there, ...added];
  if (!earlier) return { files };
  // One that is here again is not missing any more. The name alone does not tell: browsers give
  // each pasted screenshot the same.
  const missing = [...earlier.files];
  const back = added.flatMap(({ name, size }) => {
    const i = missing.findIndex((file) => file.name === name && file.size === size);
    return i < 0 ? [] : missing.splice(i, 1);
  });
  const title = files.length === 1 ? back[0]?.title : '';
  return {
    files,
    words: { ...words, fileTitle: words.fileTitle || title || '' },
    earlier: { ...earlier, files: missing },
  };
}

export class AddDraft {
  state: AddState = {
    words: { tab: 'file', ...EMPTY.file, ...EMPTY.note, ...EMPTY.webpage },
    files: [],
    saved: [],
    folderNotes: [],
    linkNotice: '',
    filled: {},
    busy: false,
    capturing: false,
    reading: false,
    error: '',
  };
  /** The Add screen that is open, and what waits for an answer there. */
  screen?: { offer?: Offer };
  private copy = new UnsavedCopy();
  private folders = 0;
  private readonly listeners = new Set<() => void>();

  readonly read = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Something is here that is never replaced without asking. */
  get started() {
    return inUse(this.state.words, this.state.files).length > 0;
  }
  /** Files that were chosen on an earlier page and have to be chosen again. */
  get missing() {
    return this.state.earlier?.files ?? [];
  }
  /** Nothing is here or on its way, so what was started on a page that has closed can come back. */
  get vacant() {
    return !this.started && !this.missing.length && !this.state.capturing;
  }

  change(part: Partial<AddState>) {
    this.state = settled({ ...this.state, ...part });
    this.copy.keep(noteOf(this.state));
    for (const listener of this.listeners) listener();
  }

  /** The student looks at another screen. Only what is said about something here is said again. */
  leave() {
    this.screen = undefined;
    const { shareNotice, folderNotes } = this.state;
    this.change({
      error: '',
      shareNotice: shareNotice?.tab && shareNotice,
      folderNotes: this.started ? folderNotes : [],
    });
  }

  write(part: Partial<Words>) {
    this.change({ words: { ...this.state.words, ...part } });
  }

  /** Turns to another tab. A title typed before anything else goes along, if that tab is empty. */
  turnTo(tab: Tab) {
    const { words, files } = this.state;
    const from = TITLE[words.tab];
    const others = inUse({ ...words, [from]: '' }, files);
    // A title on Files can be for the file that is named there.
    if (this.missing.length) others.push('file');
    const stays = others.includes(words.tab) || others.includes(tab);
    const moved = stays ? {} : { [from]: '', [TITLE[tab]]: words[from] };
    this.change({ words: { ...words, ...moved, tab }, error: '' });
  }

  /** Adds to the selection. The same file picked again is listed once. */
  addFiles(added: File[]) {
    const { files } = this.state;
    const fresh = added.filter(
      (file, i) =>
        !files.some((kept) => sameFile(kept, file)) &&
        !added.slice(0, i).some((other) => sameFile(other, file)),
    );
    this.change(withFiles(this.state, fresh, files));
  }

  /** Adds a folder's files that can be saved; the rest are listed as skipped, with reasons. */
  addFolder(
    folderFiles: File[],
    name = folderName(folderFiles),
    truncated = false,
    unread: SkippedFile[] = [],
  ) {
    const { ready, skipped, overLimit } = sortFolder(folderFiles);
    this.addFiles(ready);
    const note = { name, ready, skipped: [...unread, ...skipped], overLimit, truncated };
    const id = this.folders++;
    this.change({ folderNotes: [...this.state.folderNotes, { id, ...note }] });
  }

  /** Puts what a link or a share brought on its tab. What is on the others stays. */
  fill(offer: Offer) {
    const { filled, earlier } = this.state;
    const { tab } = offer;
    const now = {
      words: { ...this.state.words, ...wordsOf(offer), tab },
      earlier: earlier && { ...earlier, started: earlier.started.filter((other) => other !== tab) },
    };
    this.change({
      ...now,
      ...(tab === 'file' && { ...withFiles(now, offer.files), folderNotes: [] }),
      filled: { ...filled, [tab]: offer },
      error: '',
    });
  }

  /** Brings back what was started on a page that has closed, or leaves it for another visit. */
  bringBack({ files, ...words }: UnsavedNote, copy: UnsavedCopy) {
    if (!this.vacant) return false;
    this.copy = copy;
    this.change({
      words: openTab(words, [], files),
      earlier: { started: inUse(words, []), files },
    });
    return true;
  }
}
