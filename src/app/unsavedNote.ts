// What a student has started on Add and not saved outlives its page (SPEC S17). Android gives the
// installed app a new page for each link, INSIIT tile and share, and closes the one before it.
// So a page keeps a copy of its note in this browser's localStorage, and holds a Web Lock of the
// same name for as long as it is open. A copy whose lock is free has lost its page, and the next
// visit to Add shows it again. Open tabs never take or overwrite each other's note.
// The copy is removed once the note is saved or cleared. It is never sent anywhere.

const PREFIX = 'anyrecall:unsaved:';
/** How long a link waits for the page it replaced, which can close just after the new one opens. */
const CLOSING_MS = 1000;

export type Tab = 'file' | 'note' | 'webpage';
/** What is typed or captured on Add: all but the files. Each tab has its own fields. */
export interface Words {
  tab: Tab;
  /** For a single file. */
  fileTitle: string;
  title: string;
  text: string;
  url: string;
  pageTitle: string;
  pageText: string;
  /** The page that was read last. No `url`: its text belongs to no address, or was changed. */
  captured?: { url: string; title: string };
  captureNotice: string;
}
/** A chosen file. It is not copied, so it has to be chosen again. */
export interface ChosenFile {
  name: string;
  size: number;
  /** Typed for this file, if it was the only one. */
  title: string;
}
export interface UnsavedNote extends Words {
  files: ChosenFile[];
}

/** Where the browser lacks storage or locks, or blocks them, nothing is kept. */
function browser() {
  try {
    const storage = globalThis.localStorage;
    const locks = globalThis.navigator?.locks;
    return storage && locks ? { storage, locks } : undefined;
  } catch {
    return undefined;
  }
}

const isText = (value: unknown) => typeof value === 'string';

/** A stored note and when it last changed, only if every field is well formed. */
function read(storage: Storage, name: string): { at: number; note: UnsavedNote } | undefined {
  try {
    const { at, ...note } = JSON.parse(storage.getItem(name)!) as UnsavedNote & { at: number };
    const { tab, captured, files, fileTitle, title, text, url, pageTitle, pageText } = note;
    const texts = [fileTitle, title, text, url, pageTitle, pageText, note.captureNotice];
    return ['file', 'note', 'webpage'].includes(tab) &&
      texts.every(isText) &&
      files.every((f) => isText(f.name) && isText(f.title) && typeof f.size === 'number') &&
      (!captured || (isText(captured.url) && isText(captured.title))) &&
      typeof at === 'number'
      ? { at, note }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The names of the stored copies, the latest first. */
const copies = (storage: Storage) =>
  Object.keys(storage)
    .filter((name) => name.startsWith(PREFIX))
    .map((name) => ({ name, at: read(storage, name)?.at ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .map(({ name }) => name);

export function hasUnsavedNote() {
  const here = browser();
  return !!here && copies(here.storage).length > 0;
}

/** Resolves once this page has the lock, with what gives it back; or without, if it cannot. */
const hold = (locks: LockManager, name: string, options: LockOptions = {}) =>
  new Promise<(() => void) | undefined>((resolve) => {
    const held = (lock: Lock | null) =>
      lock ? new Promise<void>((letGo) => resolve(letGo)) : resolve(undefined);
    locks.request(name, options, held).catch(() => resolve(undefined));
  });

/** One note's copy, from its first change until it is saved or cleared. */
export class UnsavedCopy {
  private readonly here = browser();
  private asked = false;

  constructor(
    private name = '',
    private note?: UnsavedNote,
    /** Gives the lock back. Set while this page holds it. */
    private letGo?: () => void,
  ) {}

  /** Stores the note as it is now. Without a note, the copy is removed. */
  keep(note?: UnsavedNote) {
    if (JSON.stringify(note) === JSON.stringify(this.note)) return;
    this.note = note;
    this.store();
  }

  private store() {
    if (!this.here) return;
    const { storage, locks } = this.here;
    if (this.letGo) {
      try {
        if (this.note) storage.setItem(this.name, JSON.stringify({ at: Date.now(), ...this.note }));
        else storage.removeItem(this.name);
      } catch {
        // No room for a text this long. The copy from before stays.
      }
      if (this.note) return;
      this.letGo();
      this.letGo = undefined;
    } else if (this.note && !this.asked) {
      // The lock comes first: without it, another page would take this note for a lost one.
      this.asked = true;
      this.name ||= PREFIX + crypto.randomUUID();
      void hold(locks, this.name).then((letGo) => {
        if (!letGo) return;
        this.asked = false;
        this.letGo = letGo;
        this.store();
      });
    }
  }
}

/**
 * Offers `take` the latest note that lost its page. If it does not use it, the note stays stored
 * for the next visit to Add. Resolves within about a second in every case.
 */
export async function takeUnsavedNote(take: (note: UnsavedNote, copy: UnsavedCopy) => boolean) {
  const here = browser();
  if (!here) return;
  const { storage, locks } = here;
  const late = new AbortController();
  setTimeout(() => late.abort(), CLOSING_MS);
  for (const name of copies(storage)) {
    // The latest note can be the one of the page that is just closing, so an older one waits.
    const { signal } = late;
    const letGo = await hold(locks, name, signal.aborted ? { ifAvailable: true } : { signal });
    // Without the lock, its page is still open.
    if (!letGo) continue;
    const note = read(storage, name)?.note;
    if (note) {
      if (!take(note, new UnsavedCopy(name, note, letGo))) letGo();
      return;
    }
    // Saved or cleared a moment ago, or not readable.
    storage.removeItem(name);
    letGo();
  }
}
