import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, LoaderCircle, X } from 'lucide-react';
import type { LibraryItem, LibraryRepository, SaveInput } from '../shared';
import type { CaptureService } from '../app/services';
import { AddDraft, EMPTY, TITLE, inUse, openTab, unsaved, type Offer } from '../app/addDraft';
import { plainMessage } from '../app/plainError';
import type { SaveLink } from '../app/saveLink';
import type { SharedDraft } from '../app/shareTarget';
import { hasUnsavedNote, takeUnsavedNote, type Tab } from '../app/unsavedNote';
import { fileProblem, sameFile } from '../app/fileCheck';
import {
  MAX_FOLDER_FILES,
  freeBytes,
  isFolderEntry,
  walkEntries,
  type FolderEntry,
} from '../app/folderFiles';
import { bytes } from './hooks';
import { focusHeading } from './useScreenChange';
/** True when a paste belongs to a field the student is typing in. */
const typingIn = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
/** Folders can be picked only where the browser supports it; elsewhere Add looks as before. */
const canPickFolder = () =>
  typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;
const STARTED = {
  file: 'the files you chose',
  note: 'the note you started',
  webpage: 'the webpage you started',
};
/** Said on the Library when a save leaves something on these tabs. */
function notSaved(tabs: Tab[], files: File[]) {
  const title = tabs.includes('file') && !files.length;
  const what = tabs
    .map((tab) => (tab === 'file' && title ? 'the title you typed for a file' : STARTED[tab]))
    .join(' and ');
  const are = tabs.length > 1 || (tabs[0] === 'file' && !title) ? 'are' : 'is';
  return what && `${what.replace('the', 'The')} on Add ${are} not saved yet.`;
}
/** “notes.pdf” and 2 more */
const named = (first: string, more: number) => `“${first}”${more > 0 ? ` and ${more} more` : ''}`;
function shareName({ title, files, url }: Offer) {
  const name = title || files[0]?.name || url;
  return name ? named(name, files.length - 1) : 'new text';
}
/** Only the first click of a double click counts: the second one can land on what comes next. */
const once = (press: () => void) => (e: React.MouseEvent) => {
  if (e.detail <= 1) press();
};
/** Names something from an earlier page, with a button that lets it go. */
function Reminder({
  children,
  button,
  disabled,
  onPress,
}: {
  children: React.ReactNode;
  button: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <div className="notice" role="status">
      <span>{children}</span>
      <button
        className="text-button"
        type="button"
        disabled={disabled}
        onClick={once(() => {
          onPress();
          focusHeading();
        })}
      >
        {button}
      </button>
    </div>
  );
}
export function Add({
  repository,
  capture: { captureWebpage, extractHtml, extractPdfText, validateWebUrl },
  draft: held,
  link,
  onLinkDone,
  share,
  onShareDone,
  onSaved,
  onFailed,
}: {
  repository: Pick<LibraryRepository, 'save'>;
  capture: CaptureService;
  /** The app holds what is on Add, so that it outlives this screen. */
  draft?: React.RefObject<AddDraft | undefined>;
  /** The note a "Save to AnyRecall" link asks for, until it is used or refused. */
  link?: SaveLink;
  onLinkDone?: () => void;
  /** What another app shared, until it is used or refused. */
  share?: SharedDraft | 'missing';
  onShareDone?: () => void;
  /** `stay`: a link or a share is waiting here, so the student goes on with it after this save. */
  onSaved: (items: LibraryItem[], warning?: string, stay?: boolean) => void;
  /** Nothing was saved, and the student has left Add meanwhile. */
  onFailed?: (message: string) => void;
}) {
  const own = useRef<AddDraft>(undefined);
  const draft = ((held ?? own).current ??= new AddDraft());
  const {
    words,
    files,
    folderNotes,
    shareNotice,
    linkNotice,
    earlier,
    busy,
    capturing,
    reading,
    error,
  } = useSyncExternalStore(draft.subscribe, draft.read);
  const { tab } = words;
  const { started, missing } = draft;
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const fileList = useRef<HTMLUListElement>(null);
  const dropzone = useRef<HTMLButtonElement>(null);
  // After a remove, the file whose remove button should take focus (or the drop zone).
  const focusAfterRemove = useRef<number | undefined>(undefined);
  const removeFile = (index: number) => {
    focusAfterRemove.current = index;
    draft.change({ files: files.filter((_, i) => i !== index), shareNotice: undefined });
  };
  useEffect(() => {
    const index = focusAfterRemove.current;
    if (index === undefined) return;
    focusAfterRemove.current = undefined;
    const buttons = fileList.current?.querySelectorAll<HTMLElement>('.file-remove');
    const next = buttons?.[Math.min(index, buttons.length - 1)];
    (next ?? dropzone.current)?.focus();
  }, [files]);
  const problems = files.map(fileProblem);
  const valid = files.filter((_, i) => !problems[i]);
  const invalid = problems.filter((problem): problem is string => !!problem);
  // Each folder's summary counts only its files still selected. A folder that brought nothing
  // savable keeps its summary, so its skipped files are still explained.
  const liveFolders = folderNotes
    .map((note) => ({
      ...note,
      added: note.ready.length,
      ready: note.ready.filter((file) => files.some((kept) => sameFile(kept, file))),
    }))
    .filter((note) => note.ready.length > 0 || note.added === 0);
  // Pasting on Add: an image joins Files; text starts a note. A paste into a field stays there.
  useEffect(() => {
    const paste = (e: ClipboardEvent) => {
      const { busy, capturing } = draft.state;
      if (busy || capturing || typingIn(e.target) || typingIn(document.activeElement)) return;
      const data = e.clipboardData;
      if (!data) return;
      const pasted = Array.from(data.files ?? []);
      if (pasted.length) {
        e.preventDefault();
        draft.turnTo('file');
        draft.addFiles(pasted);
        const text =
          pasted.length === 1
            ? 'Pasted file added. Check it, then save locally.'
            : `${pasted.length} pasted files added. Check them, then save locally.`;
        draft.change({ shareNotice: { tab: 'file', text } });
        return;
      }
      const pastedText = data.getData('text/plain');
      if (!pastedText.trim()) return;
      e.preventDefault();
      draft.turnTo('note');
      const { text } = draft.state.words;
      draft.write({ text: text.trim() ? `${text}\n${pastedText}` : pastedText });
      draft.change({
        shareNotice: {
          tab: 'note',
          text: 'Pasted text added to a note. Check it, then save locally.',
        },
      });
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, []);
  // What the student started on a page that has closed comes back here first (see unsavedNote.ts).
  const [ready, setReady] = useState(() => !draft.vacant || !hasUnsavedNote());
  useEffect(() => {
    if (ready) return;
    void takeUnsavedNote((note, copy) => draft.bringBack(note, copy))
      .catch(() => {})
      .then(() => setReady(true));
  }, []);
  // A "Save to AnyRecall" link fills in a note, and a share from another app fills in what it
  // brings. The app holds both until they are used or refused here; the student still saves.
  const offer = useMemo(
    (): Offer | undefined =>
      link
        ? { source: 'link', tab: 'note', files: [], url: '', ...link }
        : share && share !== 'missing'
          ? { source: 'share', ...share }
          : undefined,
    [link, share],
  );
  const [asking, setAsking] = useState(false);
  const offered = asking ? offer : undefined;
  // A save can end after the student has left this screen, or is back on it.
  useLayoutEffect(() => {
    draft.screen = { offer };
  }, [offer]);
  useLayoutEffect(() => () => draft.leave(), []);
  const offerDone = ({ source }: Offer) => {
    setAsking(false);
    (source === 'link' ? onLinkDone : onShareDone)?.();
  };
  const fillFrom = (offer: Offer, before = '') => {
    offerDone(offer);
    draft.fill(offer);
    if (offer.source === 'link')
      draft.change({
        linkNotice: `${before}This text came from a link. ${offer.truncated ? 'Only its first 20,000 characters fit in a note. ' : ''}Check it, then save locally.`,
        shareNotice: undefined,
      });
    else
      draft.change({
        linkNotice: '',
        shareNotice: {
          tab: offer.tab,
          text: `${before}The shared ${offer.tab === 'file' ? 'files are ready. Check them' : 'text is ready. Check it'}, then save locally.`,
        },
      });
  };
  useEffect(() => {
    if (!offer || !ready) return;
    // A page that is being read is the student's own as well.
    if (draft.started || draft.state.capturing) setAsking(true);
    else fillFrom(offer);
  }, [offer, ready]);
  useEffect(() => {
    if (share !== 'missing') return;
    draft.change({
      shareNotice: {
        text: 'The shared item is no longer here. Share it again, or choose it below.',
      },
    });
    onShareDone?.();
  }, [share]);
  const question = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The student may be further down a long note when the link opens.
    if (offered) question.current?.scrollIntoView?.({ block: 'center' });
  }, [offered]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || capturing) return;
    // From here on it is the student's own, also what a link brought. Should the page close
    // meanwhile, the next one brings back what is not saved by then.
    draft.change({ busy: true, error: '', filled: { ...draft.state.filled, [tab]: undefined } });
    const saved: LibraryItem[] = [];
    /** Says why nothing was saved: here, or wherever the student is now. */
    const failed = (message: string) => {
      draft.change({ busy: false, error: message });
      if (!draft.screen) onFailed?.(`What you were saving on Add is not saved yet. ${message}`);
    };
    try {
      let inputs: SaveInput[];
      if (tab === 'file') {
        if (!files.length) throw new Error('Choose at least one file.');
        if (!valid.length)
          return failed(
            invalid.length === 1
              ? invalid[0]
              : 'None of these files can be saved. Remove them or choose other files.',
          );
        // A large batch is checked against the space left before saving, so it does not stop
        // halfway with the device full.
        const needed = valid.reduce((sum, file) => sum + file.size, 0);
        const room = await freeBytes();
        if (room !== undefined && needed > room)
          return failed(
            `These files need about ${bytes(needed)}, but only ${bytes(room)} of space is left on this device. Remove some files or free up space, then save again.`,
          );
        inputs = valid.map((file) => ({
          kind: 'file',
          file,
          title: valid.length === 1 ? words.fileTitle : undefined,
        }));
      } else {
        const { title, text, url, pageTitle, pageText } = words;
        if (!(tab === 'note' ? text : pageText).trim())
          throw new Error('Add some text before saving.');
        inputs = [
          tab === 'note'
            ? { kind: 'note', text, title }
            : { kind: 'webpage', url: validateWebUrl(url).href, text: pageText, title: pageTitle },
        ];
      }
      for (const value of inputs) {
        saved.push(await repository.save(value));
        if (tab === 'file') draft.change({ saved: valid.slice(0, saved.length) });
      }
      // Only what was saved leaves Add. What is on another tab stays, and so does what a folder
      // brought meanwhile.
      const now = draft.state;
      const left = now.files.filter((file) => tab !== 'file' || !files.includes(file));
      const rest = openTab({ ...now.words, ...EMPTY[tab] }, left, draft.missing);
      const more = inUse(rest, left);
      // Files that cannot be saved were listed with the reason; say so again on the Library.
      const folderSkipped =
        tab === 'file' ? liveFolders.reduce((sum, note) => sum + note.skipped.length, 0) : 0;
      const skipped =
        [
          tab === 'file' && invalid.length
            ? `${invalid.join(' ')} ${invalid.length} remaining file(s) were not saved.`
            : '',
          folderSkipped ? `${folderSkipped} file(s) from the folder were skipped.` : '',
          notSaved(more, left),
        ]
          .filter(Boolean)
          .join(' ') || undefined;
      draft.change({
        words: rest,
        files: left,
        saved: [],
        folderNotes: now.folderNotes.filter(
          (note) => tab !== 'file' || !folderNotes.includes(note),
        ),
        busy: false,
      });
      // A link or a share that came while this was being written or saved gets its turn now. It
      // waits for the next visit if something else is still here, or the student has left.
      const next = more.length ? undefined : draft.screen?.offer;
      onSaved(saved, skipped, !!next);
      if (next) {
        fillFrom(next, skipped ? '' : 'What you started is saved. ');
        window.scrollTo(0, 0);
        focusHeading();
      }
    } catch (cause) {
      const batch = tab === 'file' && valid.length > 1;
      const stopped = batch ? ` Stopped at ${valid[saved.length]?.name ?? 'the next item'}.` : '';
      const message = plainMessage(cause) + stopped;
      if (!saved.length) return failed(message);
      // The rest stay selected; what was saved is not offered again.
      const left = unsaved(draft.state);
      draft.change({ ...left, saved: [], busy: false });
      const remaining = valid.length - saved.length + invalid.length;
      const others = notSaved(inUse(left.words, []), []);
      onSaved(saved, `${message} ${remaining} remaining file(s) were not saved. ${others}`.trim());
    }
  };
  /** Fills in the text of a webpage. Nothing else is done here until it has been read. */
  const readPage = async (
    get: () => Promise<{ url?: string; title: string; text: string; truncated: boolean }>,
    cut: string,
  ) => {
    draft.change({ capturing: true, error: '' });
    try {
      const { url = '', title, text, truncated } = await get();
      const { pageTitle, captured } = draft.state.words;
      draft.write({
        pageText: text,
        // A title that the student typed stays. One that came with the page before does not.
        pageTitle: pageTitle === captured?.title ? title : pageTitle || title,
        captured: { url, title },
        captureNotice: truncated ? `Only the first 20,000 characters ${cut}` : '',
      });
    } catch (cause) {
      draft.change({ error: plainMessage(cause) });
    } finally {
      draft.change({ capturing: false });
    }
  };
  const capture = () =>
    readPage(() => captureWebpage(words.url), 'were captured. Check the website for the rest.');
  const importSnapshot = (file: File) =>
    readPage(async () => {
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      if (!isPdf && file.size > 2_000_000) throw new Error('HTML snapshot must be under 2 MB.');
      return isPdf ? extractPdfText(file) : extractHtml(await file.text());
    }, 'of this snapshot were captured.');
  const typedText = tab === 'note' ? words.text : words.pageText;
  return (
    <div className="add-page">
      <div className="page-heading">
        <div>
          <span className="eyebrow">YOUR PERSONAL LIBRARY</span>
          <h1 tabIndex={-1}>Add to your library</h1>
          <p>Keep the original here. Search for it in your own words later.</p>
        </div>
      </div>
      <div className="add-layout">
        <form className="surface add-form" onSubmit={save}>
          <div className="tab-bar" role="tablist" aria-label="Save type">
            {(
              [
                ['file', 'Files'],
                ['note', 'Note'],
                ['webpage', 'Webpage'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                role="tab"
                disabled={busy || capturing}
                aria-selected={tab === id}
                className={tab === id ? 'selected' : ''}
                type="button"
                onClick={() => draft.turnTo(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {offered && (
            <div className="notice" role="status" ref={question}>
              <span>
                {offered.source === 'share'
                  ? `You shared ${shareName(offered)}`
                  : `A link brought new text${offered.title && `: “${offered.title}”`}`}
                .{started && ' What you started is still here.'}
              </span>
              <span className="button-row">
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy || capturing}
                  onClick={once(() => {
                    fillFrom(offered);
                    focusHeading();
                  })}
                >
                  {offered.source === 'share' ? 'Use what I shared' : 'Use the new text'}
                </button>
                <button
                  className="text-button"
                  type="button"
                  onClick={once(() => {
                    offerDone(offered);
                    // The question has said that it is still here.
                    draft.change({ earlier: earlier && { ...earlier, started: [] } });
                    focusHeading();
                  })}
                >
                  {started ? 'Keep what I started' : 'Leave it out'}
                </button>
              </span>
            </div>
          )}
          {earlier?.started.includes(tab) && !offered && (
            <Reminder
              button="Discard it"
              disabled={busy || capturing}
              onPress={() => {
                draft.write(EMPTY[tab]);
                draft.change({ error: '' });
              }}
            >
              You started this earlier and have not saved it yet.
            </Reminder>
          )}
          {missing.length > 0 && (
            <Reminder
              button="Dismiss"
              disabled={busy || capturing}
              onPress={() => draft.change({ earlier: earlier && { ...earlier, files: [] } })}
            >
              {named(missing[0].name, missing.length - 1)} {missing.length > 1 ? 'were' : 'was'}{' '}
              chosen earlier but not saved. Choose {missing.length > 1 ? 'them' : 'it'} again.
            </Reminder>
          )}
          {linkNotice && !offered && tab === 'note' && (
            <p className="notice" role="status">
              {linkNotice}
            </p>
          )}
          {/* On every tab: the browser's own window can still be open when another one is shown. */}
          <input
            ref={input}
            hidden={tab !== 'file'}
            disabled={busy}
            aria-label="Choose files to save"
            tabIndex={-1}
            className="sr-only"
            type="file"
            multiple
            accept="image/jpeg,image/png,image/webp,application/pdf,audio/mpeg,audio/wav,audio/mp4,video/mp4"
            onChange={(e) => {
              draft.turnTo('file');
              draft.addFiles(Array.from(e.target.files ?? []));
              // Picking the same file again after removing it still reports a change.
              e.target.value = '';
            }}
          />
          {canPickFolder() && (
            <input
              ref={(element) => {
                folderInput.current = element;
                // React does not know this attribute, so it is set directly.
                element?.setAttribute('webkitdirectory', '');
              }}
              hidden={tab !== 'file'}
              disabled={busy}
              aria-label="Choose a folder to save"
              tabIndex={-1}
              className="sr-only"
              type="file"
              multiple
              onChange={(e) => {
                draft.turnTo('file');
                draft.addFolder(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          )}
          {tab === 'file' && (
            <>
              <button
                type="button"
                ref={dropzone}
                className={`dropzone ${drag ? 'dragging' : ''}`}
                disabled={busy}
                onClick={() => input.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDrag(true);
                }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDrag(false);
                  draft.change({ error: '' });
                  // A dropped folder's contents are not in the file list, so its entries are
                  // walked. They must be taken now, while the drop event is still running.
                  const entries = Array.from(e.dataTransfer.items ?? [])
                    .map((item) => item.webkitGetAsEntry?.() as FolderEntry | null | undefined)
                    .filter((entry): entry is FolderEntry => !!entry);
                  const folders = entries.filter(isFolderEntry);
                  if (!folders.length) {
                    draft.addFiles(Array.from(e.dataTransfer.files));
                    return;
                  }
                  draft.change({ reading: true });
                  void walkEntries(entries)
                    .then(({ files: found, skipped, truncated }) =>
                      draft.addFolder(
                        found,
                        folders.length === 1 ? folders[0].name : undefined,
                        truncated,
                        skipped,
                      ),
                    )
                    .catch((cause) =>
                      draft.change({
                        error: `The folder could not be read. ${plainMessage(cause)}`,
                      }),
                    )
                    .finally(() => draft.change({ reading: false }));
                }}
              >
                <strong>
                  {reading
                    ? 'Reading the folder…'
                    : files.length
                      ? `${files.length} file${files.length === 1 ? '' : 's'} selected`
                      : 'Choose files or drop them here'}
                </strong>
                <span>Images, PDFs, audio and MP4 video</span>
                <span className="small muted">
                  {files.length
                    ? 'Choose or drop more to add them'
                    : 'Originals stay on this device'}
                </span>
              </button>
              {canPickFolder() && (
                <button
                  type="button"
                  className="button secondary folder-pick"
                  disabled={busy || reading}
                  onClick={() => folderInput.current?.click()}
                >
                  Choose a folder
                </button>
              )}
              {liveFolders.map((note) => (
                <div className="folder-summary" role="status" key={note.id}>
                  <p>
                    {note.name ? `From “${note.name}”: ` : 'From the folder: '}
                    {note.ready.length} file{note.ready.length === 1 ? '' : 's'} ready to save
                    {note.skipped.length ? `, ${note.skipped.length} skipped` : ''}.
                    {note.overLimit > 0 &&
                      ` ${note.overLimit} more could be saved, but one folder adds at most ${MAX_FOLDER_FILES} files. Add the rest in another go.`}
                    {note.truncated &&
                      ' This folder is very large, so only part of it was read. Add its subfolders one at a time.'}
                  </p>
                  {note.skipped.length > 0 && (
                    <details>
                      <summary>Show skipped</summary>
                      <ul className="skipped-files" aria-label="Skipped files">
                        {note.skipped.map((skip, i) => (
                          <li key={`${skip.name}-${i}`}>{skip.reason}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              ))}
              {files.length > 1 && (
                <button
                  type="button"
                  className="text-button remove-all"
                  disabled={busy}
                  onClick={() => {
                    focusAfterRemove.current = 0;
                    draft.change({ files: [], folderNotes: [] });
                  }}
                >
                  Remove all
                </button>
              )}
              {files.length > 0 && (
                <ul className="selected-files" aria-label="Selected files" ref={fileList}>
                  {files.map((f, i) => (
                    <li key={`${f.name}-${f.size}-${f.lastModified}`}>
                      <span className="file-copy">
                        <span className="file-name">{f.name}</span>
                        <span className="file-size muted">{bytes(f.size)}</span>
                        {problems[i] && (
                          <span className="file-problem error-text">{problems[i]}</span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="icon-button file-remove"
                        aria-label={`Remove ${f.name}`}
                        disabled={busy}
                        onClick={() => removeFile(i)}
                      >
                        <X size={18} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {/* Announced when files that cannot be saved are picked. */}
              <p className="field-help error-text file-summary" aria-live="polite">
                {invalid.length
                  ? `${invalid.length === 1 ? '1 file cannot' : `${invalid.length} files cannot`} be saved. Remove ${invalid.length === 1 ? 'it' : 'them'} or choose other files.`
                  : ''}
              </p>
            </>
          )}
          {(tab !== 'file' || valid.length <= 1) && (
            <label key={`title-${tab}`}>
              Title <span className="muted">optional</span>
              <input
                value={words[TITLE[tab]]}
                readOnly={busy}
                maxLength={120}
                placeholder={
                  tab === 'note' ? 'e.g. CS437 project instructions' : 'A name you will recognize'
                }
                onChange={(e) => draft.write({ [TITLE[tab]]: e.target.value })}
              />
            </label>
          )}
          {tab === 'webpage' && (
            <>
              <label>
                Public webpage URL
                <div className="url-row">
                  <input
                    type="url"
                    required
                    placeholder="https://…"
                    value={words.url}
                    disabled={capturing || busy}
                    onChange={(e) => {
                      const url = e.target.value;
                      const { captured, pageTitle } = words;
                      // Another address clears the text of the page that was captured before.
                      if (captured?.url && url !== captured.url)
                        draft.write({
                          ...EMPTY.webpage,
                          url,
                          pageTitle: pageTitle === captured.title ? '' : pageTitle,
                        });
                      else draft.write({ url });
                    }}
                  />
                  <button
                    className="button secondary"
                    type="button"
                    disabled={busy || capturing || !words.url}
                    onClick={() => void capture()}
                  >
                    {capturing && <LoaderCircle size={16} className="spin" />} Capture
                  </button>
                </div>
              </label>
              <p className="field-help">
                Capture sends a request to this website. If it is blocked, paste its text or import
                a snapshot below.
              </p>
              <label className="snapshot-input">
                Import an HTML or PDF snapshot
                <input
                  type="file"
                  disabled={busy || capturing}
                  accept=".html,.htm,text/html,.pdf,application/pdf"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void importSnapshot(file);
                  }}
                />
              </label>
            </>
          )}
          {tab !== 'file' && (
            <label key={tab}>
              {tab === 'note' ? 'Note' : 'Saved page text'}
              <textarea
                aria-label={tab === 'note' ? 'Note' : 'Saved page text'}
                required
                rows={10}
                value={typedText}
                readOnly={busy || capturing}
                onChange={(e) => {
                  const text = e.target.value;
                  if (tab === 'note') return draft.write({ text });
                  // From here on it is the student's own, so another address does not clear it.
                  const { captured } = words;
                  draft.write({ pageText: text, captured: captured && { ...captured, url: '' } });
                }}
                placeholder={
                  tab === 'note'
                    ? 'Paste the information you want to remember.'
                    : 'Capture a page or paste its readable text here.'
                }
              />
              <span className="field-help">
                {Array.from(typedText).length.toLocaleString()} / 20,000 characters
              </span>
            </label>
          )}
          {shareNotice && (shareNotice.tab ?? tab) === tab && (
            <p className="notice" role="status">
              {shareNotice.text}
            </p>
          )}
          {error && (
            <div role="alert" className="notice error">
              {error}
            </div>
          )}
          {words.captureNotice && tab === 'webpage' && (
            <p className="notice" role="status">
              {words.captureNotice}
            </p>
          )}
          <div className="form-footer">
            <span className="small muted">Saved first. Processed locally.</span>
            <button
              className="button primary"
              disabled={busy || capturing}
              // The second click of a double click must not save text a link has just filled in.
              onClick={(e) => e.detail > 1 && e.preventDefault()}
            >
              {busy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={17} />}{' '}
              {busy ? 'Saving…' : 'Save locally'}
            </button>
          </div>
        </form>
        <aside className="save-guide">
          <span className="eyebrow">WHAT YOU CAN SAVE</span>
          <h2>One place for the things you keep.</h2>
          <dl>
            <dt>Images & screenshots</dt>
            <dd>JPEG, PNG or WebP · up to 20 MB</dd>
            <dt>PDF documents</dt>
            <dd>Up to 50 pages and 20 MB</dd>
            <dt>Notes & webpages</dt>
            <dd>Up to 20,000 characters</dd>
            <dt>Audio</dt>
            <dd>MP3, WAV or M4A · 5 min · 50 MB</dd>
            <dt>Video</dt>
            <dd>H.264 MP4 · 2 min · 100 MB</dd>
          </dl>
          <div className="guide-note">
            Search covers extracted text, English speech and visual content. Video scenes are
            sampled every five seconds.
          </div>
          <p className="small muted">HEIC, MOV and HEVC files need conversion before importing.</p>
        </aside>
      </div>
    </div>
  );
}
