// @vitest-environment jsdom
// What a student has started outlives its page (SPEC S17): the next page brings it back, and a
// link or a share asks before it replaces it. Each page here is an Add screen with what the app
// holds for it, its own memory and its own locks, and all pages share the browser's storage. As in
// the app, the library opens after a save. jsdom has no Web Locks, so the tests bring a small lock
// table. tests/e2e/started-note.spec.ts checks the built app.
import { useCallback, useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { AddDraft } from '../../src/app/addDraft';
import type { SaveLink } from '../../src/app/saveLink';
import type { CaptureService } from '../../src/app/services';
import { storeShare } from '../../src/app/shareTarget';
import { useShare } from '../../src/app/useShare';
import { AppOperationError, type LibraryItem, type SaveInput } from '../../src/shared';
import { Add } from '../../src/ui/Add';

type Run = (lock: Lock | null) => unknown;
interface Ask {
  page: object;
  name: string;
  run: Run;
  done: (value: unknown) => void;
  fail: (cause: unknown) => void;
}
/** The browser's locks. Each page has its own way to them; closing it frees what it holds. */
function lockTable() {
  const held = new Map<string, Ask>();
  let queue: Ask[] = [];
  const asked: string[] = [];
  const free = (ask: Ask) => {
    if (held.get(ask.name) !== ask) return;
    held.delete(ask.name);
    const next = queue.find(({ name }) => name === ask.name);
    queue = queue.filter((other) => other !== next);
    if (next) grant(next);
  };
  const grant = (ask: Ask) => {
    held.set(ask.name, ask);
    // The page hears of it a moment later, unless it has closed.
    setTimeout(async () => {
      if (held.get(ask.name) !== ask) return;
      try {
        ask.done(await ask.run({ name: ask.name, mode: 'exclusive' }));
      } catch (cause) {
        ask.fail(cause);
      }
      free(ask);
    });
  };
  const openPage = () => {
    const page = {};
    const request = (name: string, ...rest: [Run] | [LockOptions, Run]) =>
      new Promise((done, fail) => {
        const [options, run] = rest.length === 1 ? [{}, rest[0]] : rest;
        const ask = { page, name, run, done, fail };
        asked.push(name);
        if (options.signal && options.ifAvailable)
          fail(new DOMException('Not both.', 'NotSupportedError'));
        else if (options.signal?.aborted) fail(options.signal.reason);
        else if (!held.has(name)) grant(ask);
        else if (options.ifAvailable) setTimeout(async () => done(await run(null)));
        else {
          queue.push(ask);
          options.signal?.addEventListener('abort', () => {
            if (!queue.includes(ask)) return;
            queue = queue.filter((other) => other !== ask);
            fail(options.signal!.reason);
          });
        }
      });
    const close = () => {
      queue = queue.filter((ask) => ask.page !== page);
      for (const ask of [...held.values()]) if (ask.page === page) free(ask);
    };
    return { locks: { request }, close };
  };
  const closeAll = () => {
    held.clear();
    queue = [];
  };
  return { openPage, closeAll, held: () => [...held.keys()], asked };
}

// Newer versions of Node hide jsdom's storage behind an empty one of their own.
const { localStorage: storage } = (globalThis as unknown as { jsdom: { window: Window } }).jsdom
  .window;
let table: ReturnType<typeof lockTable>;
beforeEach(() => {
  table = lockTable();
  storage.clear();
  vi.stubGlobal('localStorage', storage);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  // A page that stayed open must not write into the next test.
  table.closeAll();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'locks');
  document.body.replaceChildren();
  window.location.hash = '';
});

const exam: SaveLink = { title: 'Exam', text: 'Moved to 5 January.', truncated: false };
const site = { url: 'https://example.test/a', title: 'Page A', text: 'Text of page A' };
const other = { url: 'https://example.test/b', title: 'Page B', text: 'Text of page B' };
const pdf = (name: string) => new File([`%PDF-1.4 ${name}`], name, { type: 'application/pdf' });
const item = { id: 'saved' } as LibraryItem;
const plain = (name: string) => new File(['x'], name, { type: 'text/plain' });
const EARLIER = 'You started this earlier and have not saved it yet.';
const missing = (name: string) => `“${name}” was chosen earlier but not saved. Choose it again.`;

/** What the browser keeps of unsaved notes, with the names and the titles of the files. */
const stored = () =>
  Object.keys(storage)
    .filter((name) => name.startsWith('anyrecall:unsaved:'))
    .map((name) => JSON.parse(storage.getItem(name)!))
    .map(({ files, ...note }: { text: string; files: { name: string; title: string }[] }) => ({
      ...note,
      files: files.map(({ name }) => name),
      titles: files.map(({ title }) => title),
    }));
const wait = (ms = 20) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
/** Pasted while the student is in no field. */
const paste = (text: string, ...files: File[]) =>
  fireEvent.paste(document.body, { clipboardData: { files, getData: () => text } });
type Save = (input: SaveInput) => Promise<LibraryItem>;
/** Saves that end when the test says so, in their order. */
function slowSave() {
  const ends: { worked: () => void; failed: () => void }[] = [];
  const save = vi.fn(
    (_input: SaveInput) =>
      new Promise<LibraryItem>((resolve, reject) =>
        ends.push({
          worked: () => resolve(item),
          failed: () => reject(new Error('The disk is full.')),
        }),
      ),
  );
  const end = async (how: 'worked' | 'failed') => {
    await waitFor(() => expect(ends).not.toHaveLength(0));
    await act(async () => ends.shift()![how]());
  };
  return { save, end };
}
/** A share from another app, as the service worker hands it over. */
function shareSheet() {
  const cache = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      put: async (key: string, value: Response) => void cache.set(key, value),
      match: async (key: string) => cache.get(key),
    }),
    delete: async () => cache.clear(),
  });
  return async (fields: Record<string, string>, ...files: File[]) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    for (const file of files) form.append('files', file);
    const id = await storeShare(form, new URL('/', location.href).href);
    window.location.hash = `#/add?share=${id}`;
  };
}

type AddProps = React.ComponentProps<typeof Add>;
/** The app around Add: it holds a link and a share until they are used or refused. */
function Page({ onAdd, link, onLinkDone, ...props }: AddProps & { onAdd: boolean }) {
  const { share, done } = useShare();
  const [used, setUsed] = useState<SaveLink>();
  // As in the app, this function stays the same: a save that began before the link came uses it.
  const latest = useRef(link);
  latest.current = link;
  const linkDone = useCallback(() => {
    setUsed(latest.current);
    onLinkDone!();
  }, []);
  if (!onAdd) return <p>Your library</p>;
  return (
    <Add
      {...props}
      link={link === used ? undefined : link}
      onLinkDone={linkDone}
      share={share}
      onShareDone={done}
    />
  );
}
function openPage({ link, save = async () => item }: { link?: SaveLink; save?: Save } = {}) {
  const { locks, close } = table.openPage();
  const ownLocks = () =>
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
  ownLocks();
  const memory: React.RefObject<AddDraft | undefined> = { current: undefined };
  const container = document.body.appendChild(document.createElement('div'));
  container.id = 'main';
  const onSaved = vi.fn<AddProps['onSaved']>((_items, _warning, stay) => void (stay || leave()));
  const onFailed = vi.fn();
  const onLinkDone = vi.fn();
  const capture = {
    captureWebpage: async (url: string) => ({
      ...(url === other.url ? other : site),
      truncated: true,
    }),
    extractHtml: (text: string) => ({ title: 'Snapshot', text, truncated: /^A long/.test(text) }),
    validateWebUrl: (url: string) => new URL(url),
  } as unknown as CaptureService;
  const page = (onAdd: boolean) => (
    <Page
      onAdd={onAdd}
      repository={{ save }}
      capture={capture}
      draft={memory}
      link={link}
      onLinkDone={onLinkDone}
      onSaved={onSaved}
      onFailed={onFailed}
    />
  );
  const view = render(page(true), { container });
  const leave = () => view.rerender(page(false));
  const on = within(container);
  const field = (name: string | RegExp) =>
    on.queryByRole<HTMLInputElement | HTMLTextAreaElement>('textbox', { name });
  const type = (name: string | RegExp, value: string) =>
    fireEvent.change(field(name)!, { target: { value } });
  const tab = (name: string) => fireEvent.click(on.getByRole('tab', { name }));
  return {
    on,
    onSaved,
    onFailed,
    onLinkDone,
    tab,
    type,
    value: (name: string | RegExp) => field(name)?.value,
    note: () => field('Note')?.value,
    write(text: string, title = '') {
      tab('Note');
      type('Note', text);
      type(/^Title/, title);
    },
    choose: (...files: File[]) =>
      fireEvent.change(on.getByLabelText('Choose files to save'), { target: { files } }),
    /** Drops a folder. It is read when the test calls what this returns, all but “locked” files. */
    drop(name: string, ...files: File[]) {
      const entries = files.map((file) => ({
        name: file.name,
        isFile: true,
        file: (done: (file: File) => void, fail: () => void) =>
          file.name.startsWith('locked') ? fail() : done(file),
      }));
      let read = () => {};
      const batches = [entries, []];
      const readEntries = (done: (entries: unknown[]) => void) => {
        read = () => done(batches.shift()!);
        if (batches.length === 1) read();
      };
      const folder = { name, isDirectory: true, createReader: () => ({ readEntries }) };
      const dataTransfer = { files: [], items: [{ webkitGetAsEntry: () => folder }] };
      fireEvent.drop(container.querySelector('.dropzone')!, { dataTransfer });
      return () => act(async () => read());
    },
    /** Imports a saved page. It is read when the test calls what this returns. */
    importPage(text: string) {
      let read = () => {};
      const file = Object.assign(new File([text], 'page.html', { type: 'text/html' }), {
        text: () => new Promise<string>((done) => (read = () => done(text))),
      });
      const input = on.getByLabelText('Import an HTML or PDF snapshot');
      fireEvent.change(input, { target: { files: [file] } });
      return () => act(async () => read());
    },
    press: async (name: string) => fireEvent.click(await on.findByRole('button', { name })),
    save: () => fireEvent.submit(on.getByRole('button', { name: 'Save locally' }).closest('form')!),
    /** The files on the form. */
    listed: () =>
      on.queryAllByRole('button', { name: /^Remove .+\./ }).map((b) => b.ariaLabel!.slice(7)),
    openTab: () => on.getAllByRole('tab').find((t) => t.ariaSelected === 'true')!.textContent,
    /** The student looks at another screen of the same page. */
    leave,
    /** Back on Add, perhaps because another link opened in this page. */
    comeBack(another?: SaveLink) {
      if (another) link = { ...another };
      ownLocks();
      view.rerender(page(true));
    },
    /** Android has replaced the page, or the student closed the tab. */
    close() {
      close();
      view.unmount();
    },
  };
}

it('[S17] brings a started note back when its page has closed, and a link asks before replacing it', async () => {
  const first = openPage();
  first.write('Half-written', 'Lab report');
  await waitFor(() => expect(stored()).toMatchObject([{ text: 'Half-written' }]));
  expect(table.asked).toHaveLength(1);
  first.close();

  const second = openPage({ link: exam });
  await second.press('Keep what I started');
  expect(second.note()).toBe('Half-written');
  expect(second.value(/^Title/)).toBe('Lab report');
  // The question has said that it is still here.
  expect(second.on.queryByText(EARLIER)).toBeNull();
  second.leave();
  second.comeBack();
  expect(second.note()).toBe('Half-written');
  expect(second.on.queryByText(EARLIER)).toBeNull();
  second.close();

  const third = openPage({ link: exam });
  await third.on.findByText(/^A link brought new text: “Exam”\. What you started is still here/);
  expect(third.on.queryByText(EARLIER)).toBeNull();
  await third.press('Use the new text');
  expect(third.note()).toBe(exam.text);
  expect(third.on.queryByText(EARLIER)).toBeNull();
  // Let go by choice, and nothing of the link is kept yet.
  expect(stored()).toEqual([]);
  await waitFor(() => expect(table.held()).toEqual([]));

  // What was started on another tab is still called that.
  third.write('Half-written');
  third.tab('Webpage');
  third.type(/^Public webpage/, site.url);
  await waitFor(() => expect(stored()).toMatchObject([{ url: site.url }]));
  third.close();
  const fourth = openPage({ link: exam });
  await fourth.press('Use the new text');
  expect(fourth.on.queryByText(EARLIER)).toBeNull();
  fourth.tab('Webpage');
  fourth.on.getByText(EARLIER);
});

it('[S17] keeps nothing of a link until the student changes or saves its text', async () => {
  const { save, end } = slowSave();
  const page = openPage({ link: exam, save });
  expect(page.note()).toBe(exam.text);
  page.leave();
  page.comeBack();
  await wait();
  expect(page.note()).toBe(exam.text);
  expect(stored()).toEqual([]);
  page.type('Note', `${exam.text} Ask about the lab.`);
  await waitFor(() =>
    expect(stored()).toMatchObject([
      { tab: 'note', title: 'Exam', text: 'Moved to 5 January. Ask about the lab.' },
    ]),
  );
  page.type('Note', exam.text);
  expect(stored()).toEqual([]);
  page.type(/^Title/, 'Exam moved');
  await waitFor(() => expect(stored()).toMatchObject([{ title: 'Exam moved', text: exam.text }]));
  page.type(/^Title/, exam.title);
  expect(stored()).toEqual([]);

  // The page can close while the save runs, or after it has failed.
  page.save();
  await waitFor(() => expect(stored()).toMatchObject([{ title: 'Exam', text: exam.text }]));
  await end('failed');
  await page.on.findByRole('alert');
  await wait();
  expect(stored()).toMatchObject([{ title: 'Exam', text: exam.text }]);
});

it('[S17] waits a moment for the page a link replaced, and leaves an open page its note', async () => {
  const first = openPage();
  first.write('In the first page');
  await waitFor(() => expect(stored()).toHaveLength(1));
  // In split screen, Android can close the old page after the new one has started.
  const second = openPage({ link: exam });
  await wait(100);
  expect(second.note()).toBeUndefined();
  first.close();
  await second.press('Keep what I started');
  expect(second.note()).toBe('In the first page');

  // This one stays open, so the next link waits a second at most and leaves its note alone.
  const third = openPage({ link: exam });
  await waitFor(() => expect(third.note()).toBe(exam.text), { timeout: 1500 });
  third.type('Note', 'In the third page');
  second.type('Note', 'Still in the second page');
  await waitFor(() =>
    expect(
      stored()
        .map(({ text }) => text)
        .sort(),
    ).toEqual(['In the third page', 'Still in the second page']),
  );

  // Both close at once while the next page looks. It takes one; the other stays for later.
  const fourth = openPage();
  await wait();
  second.close();
  third.close();
  await fourth.on.findByText(EARLIER);
  const taken = fourth.note();
  fourth.press('Discard it');
  await waitFor(() => expect(fourth.note()).toBe(''));
  fourth.leave();
  fourth.comeBack();
  await fourth.on.findByText(EARLIER);
  expect([taken, fourth.note()].sort()).toEqual(['In the third page', 'Still in the second page']);
});

it('[S17] leaves an earlier note for the next visit when the student has already left Add', async () => {
  const first = openPage();
  first.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  const second = openPage();
  second.leave();
  first.close();
  await wait();
  second.comeBack();
  await waitFor(() => expect(second.note()).toBe('Half-written'));
});

it('[S17] shows the latest note first, and the one before it on the next visit to Add', async () => {
  const pages = [openPage(), openPage()];
  pages[0].write('Older');
  await waitFor(() => expect(stored()).toHaveLength(1));
  await wait(5);
  pages[1].write('Newer');
  await waitFor(() => expect(stored()).toHaveLength(2));
  await wait(5);
  // Looked at again, but not changed.
  pages[0].leave();
  pages[0].comeBack();
  for (const page of pages) page.close();

  table.asked.length = 0;
  const page = openPage();
  await waitFor(() => expect(page.note()).toBe('Newer'));
  await wait();
  // The other one is left alone.
  expect(table.asked).toHaveLength(1);
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(1));
  expect(stored()).toMatchObject([{ text: 'Older' }]);
  page.leave();
  page.comeBack();
  await waitFor(() => expect(page.note()).toBe('Older'));
  page.on.getByText(EARLIER);
});

it('[S17] gives the latest note a moment to lose its page before it shows an older one', async () => {
  const [old, latest] = [openPage(), openPage()];
  old.write('From last week');
  await waitFor(() => expect(stored()).toHaveLength(1));
  await wait(5);
  latest.write('Written a moment ago');
  await waitFor(() => expect(stored()).toHaveLength(2));
  old.close();
  const third = openPage({ link: exam });
  await wait(100);
  latest.close();
  await third.on.findByText(/^A link brought new text/);
  expect(third.note()).toBe('Written a moment ago');

  // That page stays open now. The older note does not wait for it longer than a second.
  const fourth = openPage({ link: exam });
  await fourth.on.findByText(/^A link brought new text/, {}, { timeout: 1500 });
  expect(fourth.note()).toBe('From last week');
});

it('[S17] does not put an earlier note over what the student is writing', async () => {
  const first = openPage();
  first.write('Started first');
  await waitFor(() => expect(stored()).toHaveLength(1));
  const second = openPage();
  second.write('Started second');
  first.close();
  await wait(100);
  expect(second.note()).toBe('Started second');
  expect(second.on.queryByText(EARLIER)).toBeNull();
  await waitFor(() => expect(stored()).toHaveLength(2));
  second.save();
  await waitFor(() => expect(stored()).toMatchObject([{ text: 'Started first' }]));
  second.leave();
  second.comeBack();
  await waitFor(() => expect(second.note()).toBe('Started first'));
});

it('[S17] an earlier note waits while a snapshot is being read', async () => {
  const first = openPage();
  first.tab('Webpage');
  first.type(/^Title/, 'Lab page');
  first.type('Saved page text', 'From the lab page');
  await waitFor(() => expect(stored()).toHaveLength(1));

  // Picked in the moment in which the page before it closes.
  const second = openPage();
  second.tab('Webpage');
  const read = second.importPage('A long page');
  first.close();
  await wait(50);
  await read();
  const shown = () => [second.value(/^Title/), second.value('Saved page text')];
  expect(shown()).toEqual(['Snapshot', 'A long page']);
  second.type(/^Public webpage/, site.url);
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledTimes(1));
  second.comeBack();
  await waitFor(() => expect(shown()).toEqual(['Lab page', 'From the lab page']));
});

it('[S17] an earlier note waits while files are named that have to be chosen again', async () => {
  const [old, latest] = [openPage(), openPage()];
  old.write('From last week');
  await waitFor(() => expect(stored()).toHaveLength(1));
  await wait(5);
  latest.choose(pdf('scan.pdf'));
  await waitFor(() => expect(stored()).toHaveLength(2));
  old.close();
  latest.close();

  const page = openPage();
  await page.on.findByText(missing('scan.pdf'));
  page.leave();
  page.comeBack();
  // An older note is looked at after a second.
  await wait(1100);
  page.on.getByText(missing('scan.pdf'));
  await page.press('Dismiss');
  page.leave();
  page.comeBack();
  await waitFor(() => expect(page.note()).toBe('From last week'));
});

it('[S17] keeps the copy until the save is done, also when the student leaves Add meanwhile', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save });
  page.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  page.save();
  await wait();
  expect(stored()).toHaveLength(1);
  await end('failed');
  expect((await page.on.findByRole('alert')).textContent).toBe('The disk is full.');
  expect(stored()).toMatchObject([{ text: 'Half-written' }]);

  page.save();
  page.leave();
  await wait();
  expect(stored()).toHaveLength(1);
  await end('worked');
  expect(page.onSaved).toHaveBeenCalledTimes(1);
  expect(stored()).toEqual([]);
  await waitFor(() => expect(table.held()).toEqual([]));
  expect(page.onFailed).not.toHaveBeenCalled();
});

it('[S17] says so when a save fails after the student has left Add, and keeps the text there', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save });
  page.write('Half-written', 'With a title');
  await waitFor(() => expect(stored()).toHaveLength(1));
  page.save();
  page.leave();
  await end('failed');
  expect(page.onSaved).not.toHaveBeenCalled();
  expect(page.onFailed).toHaveBeenCalledExactlyOnceWith(
    'What you were saving on Add is not saved yet. The disk is full.',
  );
  // Said once more where it can be tried again, and not on every visit.
  page.comeBack();
  expect(page.on.getByRole('alert').textContent).toBe('The disk is full.');
  expect([page.note(), page.value(/^Title/)]).toEqual(['Half-written', 'With a title']);
  expect(page.on.queryByText(EARLIER)).toBeNull();
  page.leave();
  page.comeBack();
  expect(page.on.queryByRole('alert')).toBeNull();
  expect(page.note()).toBe('Half-written');
  page.close();

  // A link's text too, though it was not changed: the student wanted it saved. The save can end
  // before the browser has given this page a lock for the text.
  await waitFor(() => expect(table.held()).toEqual([]));
  storage.clear();
  const next = openPage({ link: exam, save: () => Promise.reject(new Error('The disk is full.')) });
  next.save();
  next.leave();
  await waitFor(() => expect(next.onFailed).toHaveBeenCalledTimes(1));
  next.comeBack();
  expect(next.note()).toBe(exam.text);
  await waitFor(() => expect(stored()).toMatchObject([{ text: exam.text }]));
});

it('[S17] a failed save stays with this page, also without storage', async () => {
  const { save, end } = slowSave();
  const first = openPage({ save });
  first.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  // The storage is full, so the copy has only the first words.
  const full = vi.spyOn(Object.getPrototypeOf(storage), 'setItem').mockImplementation(() => {
    throw new DOMException('Full.', 'QuotaExceededError');
  });
  first.type('Note', 'Half-written, and an hour of work');
  first.save();
  first.leave();
  await end('failed');
  full.mockRestore();
  // Another tab does not take it.
  const other = openPage();
  await wait(1100);
  other.tab('Note');
  expect(other.note()).toBe('');
  first.comeBack();
  expect(first.note()).toBe('Half-written, and an hour of work');
  first.close();
  other.close();

  vi.stubGlobal('localStorage', undefined);
  const second = openPage({ save });
  second.write('Half-written');
  second.save();
  second.leave();
  await end('failed');
  second.comeBack();
  expect(second.note()).toBe('Half-written');
});

it('[S17] takes no changes while it is saving', async () => {
  const first = openPage();
  first.tab('Webpage');
  first.type(/Public webpage/, site.url);
  first.type('Saved page text', 'Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  first.close();
  const { save, end } = slowSave();
  const page = openPage({ save });
  await page.on.findByText(EARLIER);
  const locked = () => [
    ...['Capture', 'Discard it'].map((name) => page.on.getByRole('button', { name })),
    page.on.getByLabelText('Import an HTML or PDF snapshot'),
    ...page.on.getAllByRole('textbox'),
  ];
  const open = (all: HTMLElement[]) =>
    all.filter((one) => !one.matches(':disabled, [readonly]')).length;
  expect(open(locked())).toBe(6);
  page.save();
  await wait();
  expect(open(locked())).toBe(0);
  paste('Pasted');
  expect([page.openTab(), page.value('Saved page text')]).toEqual(['Webpage', 'Half-written']);
  await end('failed');
  expect(open(locked())).toBe(6);
  page.on.getByRole('alert');
  // Said of the last try, not of the one that is running.
  page.save();
  expect(page.on.queryByRole('alert')).toBeNull();
  await end('failed');
  page.on.getByRole('alert');
  await page.press('Discard it');
  expect(page.on.queryByRole('alert')).toBeNull();
});

it('[S17] keeps a link waiting when the student leaves Add before the save is done', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save, link: exam });
  page.type('Note', 'Changed');
  page.comeBack({ ...exam, title: 'Quiz', text: 'On Friday.' });
  await page.on.findByText(/^A link brought new text: “Quiz”/);
  page.save();
  page.leave();
  await end('worked');
  expect(page.onSaved).toHaveBeenCalledWith([item], undefined, false);
  expect(page.onLinkDone).toHaveBeenCalledTimes(1);
  page.comeBack();
  expect(page.note()).toBe('On Friday.');
});

it('[S17] saves one tab and leaves what is on another one, also for the next page', async () => {
  const first = openPage();
  first.write('Half-written', 'Lab report');
  first.tab('Files');
  first.choose(pdf('scan.pdf'));
  await waitFor(() =>
    expect(stored()).toMatchObject([{ text: 'Half-written', files: ['scan.pdf'] }]),
  );
  first.close();

  // The student does what the notice says. The note is still there after that.
  const second = openPage();
  await second.on.findByText(EARLIER);
  second.on.getByText(missing('scan.pdf'));
  second.tab('Files');
  second.choose(pdf('scan.pdf'));
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledTimes(1));
  const note = 'The note you started on Add is not saved yet.';
  expect(second.onSaved).toHaveBeenLastCalledWith([item], note, false);
  second.comeBack();
  expect([second.openTab(), second.note(), second.value(/^Title/)]).toEqual([
    'Note',
    'Half-written',
    'Lab report',
  ]);
  second.on.getByText(EARLIER);
  expect(stored()).toMatchObject([{ text: 'Half-written', title: 'Lab report', files: [] }]);
  second.close();

  // The other way round, with a link waiting. It asks when the student comes back.
  const third = openPage();
  await waitFor(() => expect(third.note()).toBe('Half-written'));
  third.tab('Files');
  third.choose(pdf('slides.pdf'), pdf('notes.pdf'));
  third.comeBack(exam);
  third.tab('Note');
  third.save();
  await waitFor(() => expect(third.onSaved).toHaveBeenCalledTimes(1));
  const files = 'The files you chose on Add are not saved yet.';
  expect(third.onSaved).toHaveBeenLastCalledWith([item], files, false);
  expect(stored()).toMatchObject([{ title: '', text: '', files: ['slides.pdf', 'notes.pdf'] }]);
  third.comeBack();
  await third.press('Keep what I started');
  expect([third.openTab(), third.listed()]).toEqual(['Files', ['slides.pdf', 'notes.pdf']]);
  // They were chosen just now.
  expect(third.on.queryByText(EARLIER)).toBeNull();
  third.save();
  await waitFor(() => expect(third.onSaved).toHaveBeenCalledTimes(2));
  expect(third.onSaved).toHaveBeenLastCalledWith([item, item], undefined, false);
  expect(stored()).toEqual([]);
  third.comeBack();
  expect(third.listed()).toEqual([]);

  // An address is something started too.
  third.tab('Webpage');
  third.type(/Public webpage/, site.url);
  third.tab('Files');
  third.choose(pdf('last.pdf'));
  third.save();
  await waitFor(() => expect(third.onSaved).toHaveBeenCalledTimes(3));
  const webpage = 'The webpage you started on Add is not saved yet.';
  expect(third.onSaved).toHaveBeenLastCalledWith([item], webpage, false);
  third.comeBack();
  expect([third.openTab(), third.value(/Public webpage/)]).toEqual(['Webpage', site.url]);
});

it('[S17] each tab has its own title and text, and is saved with them', async () => {
  const save = vi.fn(async (_input: SaveInput) => item);
  const page = openPage({ save });
  page.write('My own words', 'Lab report');
  page.tab('Webpage');
  expect([page.value('Saved page text'), page.value(/^Title/)]).toEqual(['', '']);
  page.type(/Public webpage/, site.url);
  page.tab('Files');
  page.choose(pdf('photo.pdf'));
  expect(page.value(/^Title/)).toBe('');
  page.type(/^Title/, 'Whiteboard photo');

  // Capturing a page leaves the note alone, and the page gets its own title.
  page.tab('Webpage');
  await page.press('Capture');
  await waitFor(() => expect(page.value('Saved page text')).toBe(site.text));
  expect(page.value(/^Title/)).toBe(site.title);
  page.on.getByText(/^Only the first 20,000 characters/);
  page.tab('Note');
  expect([page.note(), page.value(/^Title/)]).toEqual(['My own words', 'Lab report']);
  await waitFor(() =>
    expect(stored()).toMatchObject([
      {
        files: ['photo.pdf'],
        titles: ['Whiteboard photo'],
        title: 'Lab report',
        text: 'My own words',
        url: site.url,
        pageTitle: site.title,
        pageText: site.text,
      },
    ]),
  );

  page.tab('Files');
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: 'file', title: 'Whiteboard photo' }),
  );
  const both = 'The note you started and the webpage you started on Add are not saved yet.';
  expect(page.onSaved).toHaveBeenLastCalledWith([item], both, false);
  page.comeBack();
  expect([page.openTab(), page.note(), page.value(/^Title/)]).toEqual([
    'Note',
    'My own words',
    'Lab report',
  ]);
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(2));
  expect(save).toHaveBeenLastCalledWith({
    kind: 'note',
    text: 'My own words',
    title: 'Lab report',
  });
  page.comeBack();
  expect([page.openTab(), page.value('Saved page text')]).toEqual(['Webpage', site.text]);
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(3));
  expect(save).toHaveBeenLastCalledWith({ kind: 'webpage', ...site });
  expect(page.onSaved).toHaveBeenLastCalledWith([item], undefined, false);
  expect(stored()).toEqual([]);
  page.comeBack();
  page.tab('Webpage');
  expect([page.value(/Public webpage/), page.value('Saved page text')]).toEqual(['', '']);
  expect(page.on.queryByText(/^Only the first 20,000 characters/)).toBeNull();
});

it('[S17] a title typed before anything else goes along to the tab it is for', () => {
  const page = openPage();
  const title = () => page.value(/^Title/);
  page.type(/^Title/, 'Lab report');
  page.tab('Webpage');
  expect(title()).toBe('Lab report');
  page.tab('Note');
  expect(title()).toBe('Lab report');
  page.type('Note', 'My own words');
  // It belongs to the note now.
  page.tab('Files');
  expect(title()).toBe('');
  page.type(/^Title/, 'A photo');
  // Never in place of one that is there, nor to something that has none.
  page.tab('Note');
  expect(title()).toBe('Lab report');
  page.type(/^Title/, '');
  page.tab('Files');
  expect(title()).toBe('A photo');
  page.tab('Note');
  expect(title()).toBe('');
  page.tab('Files');
  page.choose(pdf('photo.pdf'));
  page.type(/^Title/, '');
  page.tab('Webpage');
  page.type(/^Title/, 'A page');
  page.tab('Files');
  expect(title()).toBe('');
  page.close();

  // The same when something is pasted there. More text joins the note.
  const second = openPage();
  second.type(/^Title/, 'Mess timings');
  paste('From 7:30 pm.');
  paste('Until 9:30 pm.');
  expect([second.note(), second.value(/^Title/)]).toEqual([
    'From 7:30 pm.\nUntil 9:30 pm.',
    'Mess timings',
  ]);
  second.close();
  const third = openPage();
  third.tab('Note');
  third.type(/^Title/, 'Whiteboard');
  paste('', pdf('photo.pdf'));
  expect([third.openTab(), third.listed(), third.value(/^Title/)]).toEqual([
    'Files',
    ['photo.pdf'],
    'Whiteboard',
  ]);
});

it('[S17] a title stays with what it was typed for', async () => {
  const save = vi.fn(async (_input: SaveInput) => item);
  const page = openPage({ save });
  const saved = async (times: number) => {
    await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(times));
    page.comeBack();
    return save.mock.lastCall![0].title;
  };
  // A file's title does not go to a note or a page that has none, and stays until it is saved.
  page.write('Without a title');
  page.tab('Webpage');
  page.type(/^Public webpage/, site.url);
  page.type('Saved page text', 'Without a title either');
  page.tab('Files');
  page.choose(pdf('one.pdf'));
  page.type(/^Title/, 'For one file');
  page.tab('Note');
  page.save();
  expect(await saved(1)).toBe('');
  page.tab('Webpage');
  page.save();
  expect(await saved(2)).toBe('');
  expect([page.openTab(), page.value(/^Title/)]).toEqual(['Files', 'For one file']);
  // Several files keep their own names.
  page.choose(pdf('two.pdf'));
  page.save();
  expect(await saved(3)).toBeUndefined();
  expect(save.mock.calls.map(([input]) => input.kind)).toEqual(['note', 'webpage', 'file', 'file']);

  // A note's title does not go to a page. One of a file that is gone waits for the next file.
  page.write('A note', 'For the note');
  page.tab('Webpage');
  page.type(/^Public webpage/, site.url);
  page.type('Saved page text', 'No title');
  page.tab('Files');
  page.choose(pdf('three.pdf'));
  page.type(/^Title/, 'For a file');
  await page.press('Remove three.pdf');
  page.tab('Webpage');
  page.save();
  expect(await saved(4)).toBe('');
  expect(page.onSaved.mock.lastCall![1]).toBe(
    'The title you typed for a file and the note you started on Add are not saved yet.',
  );
  page.tab('Files');
  expect(page.value(/^Title/)).toBe('For a file');
  page.tab('Note');
  page.save();
  expect(await saved(5)).toBe('For the note');
  expect(page.onSaved.mock.lastCall![1]).toBe(
    'The title you typed for a file on Add is not saved yet.',
  );
  expect([page.openTab(), page.value(/^Title/)]).toEqual(['Files', 'For a file']);
});

it('[S17] the title of a missing file waits for that file', async () => {
  const save = vi.fn(async (_input: SaveInput) => item);
  const scan = pdf('scan.pdf');
  /** A page that closes with the file and its title, and the next one. */
  const nextPage = async (link?: SaveLink) => {
    const first = openPage();
    first.choose(scan);
    first.type(/^Title/, 'Whiteboard');
    await waitFor(() => expect(stored()).toMatchObject([{ titles: ['Whiteboard'] }]));
    first.close();
    const next = openPage({ save, link });
    await next.on.findByText(missing('scan.pdf'));
    if (link) await waitFor(() => expect(next.note()).toBe(link.text));
    next.tab('Files');
    expect(next.value(/^Title/)).toBe('');
    return next;
  };

  // It does not go to a note, also not to a pasted one, and is kept until the file is here again.
  const second = await nextPage();
  paste('Pasted');
  expect([second.note(), second.value(/^Title/)]).toEqual(['Pasted', '']);
  expect(stored()).toMatchObject([{ title: '', files: ['scan.pdf'], titles: ['Whiteboard'] }]);
  second.save();
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith({ kind: 'note', text: 'Pasted', title: '' }),
  );
  second.comeBack();
  second.choose(scan);
  expect(second.value(/^Title/)).toBe('Whiteboard');
  second.save();
  await waitFor(() => expect(save.mock.lastCall![0].title).toBe('Whiteboard'));
  second.close();

  // Nor to another file of the same size. A link's text has a place of its own, so it does not ask.
  const third = await nextPage(exam);
  const other = pdf('copy.pdf');
  expect(other.size).toBe(scan.size);
  third.choose(other);
  expect(third.value(/^Title/)).toBe('');
  third.on.getByText(missing('scan.pdf'));
  third.type(/^Title/, 'For the other');
  third.choose(scan);
  await third.press('Remove scan.pdf');
  expect(third.value(/^Title/)).toBe('For the other');
  await third.press('Remove copy.pdf');
  third.type(/^Title/, '');
  third.tab('Note');
  expect(third.note()).toBe(exam.text);
  third.close();

  // A title typed on another tab stays there while the file is named, and one typed here stays here.
  const fourth = await nextPage();
  fourth.tab('Note');
  fourth.type(/^Title/, 'For a note');
  fourth.tab('Files');
  expect(fourth.value(/^Title/)).toBe('');
  fourth.type(/^Title/, 'For the next file');
  fourth.tab('Webpage');
  expect(fourth.value(/^Title/)).toBe('');
  // Dismissed, the file's own title goes with its name, and nothing else.
  await fourth.press('Dismiss');
  expect(stored()).toMatchObject([
    { title: 'For a note', fileTitle: 'For the next file', files: [] },
  ]);
  fourth.close();
  storage.clear();

  // Several files are saved under their own names, so none of them gets it on the next page.
  const fifth = openPage();
  fifth.choose(scan);
  fifth.type(/^Title/, 'Whiteboard');
  fifth.choose(pdf('slides.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['scan.pdf', 'slides.pdf'] }]));
  fifth.close();
  const sixth = openPage();
  await sixth.on.findByText(/^“scan\.pdf” and 1 more were chosen earlier/);
  sixth.choose(scan);
  expect(sixth.value(/^Title/)).toBe('');
  sixth.close();
  storage.clear();

  // One that the student has typed meanwhile stays.
  const seventh = await nextPage();
  seventh.type(/^Title/, 'Whiteboard in 7/101');
  seventh.choose(scan);
  expect(seventh.value(/^Title/)).toBe('Whiteboard in 7/101');
});

it('[S17] the title of a file that is missing or saved goes to no other file', async () => {
  // Browsers give every pasted screenshot the same name.
  const shot = (content: string) => new File([content], 'image.png', { type: 'image/png' });
  const first = openPage();
  paste('', shot('The timetable'));
  first.type(/^Title/, 'Timetable');
  await waitFor(() => expect(stored()).toMatchObject([{ titles: ['Timetable'] }]));
  first.close();
  const second = openPage();
  await second.on.findByText(missing('image.png'));
  paste('', shot('What the mess serves'));
  expect(second.value(/^Title/)).toBe('');
  second.on.getByText(missing('image.png'));
  await second.press('Remove image.png');

  // Nor does a title typed for the next file take its place when this page closes as well.
  second.type(/^Title/, 'For the next file');
  await waitFor(() =>
    expect(stored()).toMatchObject([{ fileTitle: 'For the next file', titles: ['Timetable'] }]),
  );
  second.close();
  const third = openPage();
  await third.on.findByText(missing('image.png'));
  third.tab('Files');
  expect(third.value(/^Title/)).toBe('For the next file');
  third.type(/^Title/, '');
  third.choose(pdf('slides.pdf'));
  await waitFor(() =>
    expect(stored()).toMatchObject([
      { files: ['slides.pdf', 'image.png'], titles: ['', 'Timetable'] },
    ]),
  );
  third.close();

  // Two are missing now, and only one of them has a title. Together, neither shows it.
  const fourth = openPage();
  await fourth.on.findByText(/^“slides\.pdf” and 1 more were chosen earlier/);
  fourth.choose(shot('The timetable'), pdf('slides.pdf'));
  expect(fourth.on.queryByText(/chosen earlier/)).toBeNull();
  await fourth.press('Remove image.png');
  expect(fourth.value(/^Title/)).toBe('');
  await fourth.press('Remove slides.pdf');
  fourth.close();

  // When the page closes with the first of two files saved, its title is not for the second one.
  const { save, end } = slowSave();
  const fifth = openPage({ save });
  fifth.choose(pdf('scan.pdf'));
  fifth.type(/^Title/, 'Whiteboard');
  fifth.choose(pdf('slides.pdf'));
  fifth.save();
  await end('worked');
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['slides.pdf'], titles: [''] }]));
  fifth.close();
  const sixth = openPage();
  await sixth.on.findByText(missing('slides.pdf'));
  sixth.choose(pdf('slides.pdf'));
  expect(sixth.value(/^Title/)).toBe('');
});

it('[S17] a captured or imported page replaces no title, no note and nothing typed for another', async () => {
  const save = vi.fn(async (_input: SaveInput) => item);
  const page = openPage({ save });
  page.write('My own words');
  const text = () => page.value('Saved page text');
  const title = () => page.value(/^Title/);
  page.tab('Webpage');
  page.type(/^Public webpage/, 'https://EXAMPLE.test/a');
  // The note beside it is not the text of the page.
  page.save();
  await page.on.findByText('Add some text before saving.');
  expect(save).not.toHaveBeenCalled();

  await page.press('Capture');
  expect(page.on.queryByRole('alert')).toBeNull();
  await waitFor(() => expect([text(), title()]).toEqual([site.text, site.title]));
  // The address as the website has it is still the same page. Another one is not.
  page.type(/^Public webpage/, site.url);
  expect([text(), title()]).toEqual([site.text, site.title]);
  page.type(/^Public webpage/, `${site.url}b`);
  expect([text(), title()]).toEqual(['', '']);

  page.type(/^Title/, 'My own title');
  await page.press('Capture');
  await waitFor(() => expect(text()).toBe(site.text));
  page.type(/^Public webpage/, `${site.url}c`);
  expect([text(), title()]).toEqual(['', 'My own title']);

  // An imported page belongs to no address, so another one leaves it alone.
  await page.press('Capture');
  await waitFor(() => expect(text()).toBe(site.text));
  await page.importPage('From a saved page')();
  page.type(/^Public webpage/, `${site.url}d`);
  expect([text(), title()]).toEqual(['From a saved page', 'My own title']);
  page.type(/^Title/, '');
  await page.importPage('From a saved page')();
  expect(title()).toBe('Snapshot');
  page.tab('Note');
  expect([page.note(), title()]).toEqual(['My own words', '']);
});

it('[S17] each page gets its own title, also after the student changed the text of the one before', async () => {
  const first = openPage();
  const shown = (page = first) => [page.value(/^Title/), page.value('Saved page text')];
  first.tab('Webpage');
  first.type(/^Public webpage/, site.url);
  await first.press('Capture');
  await waitFor(() => expect(shown()).toEqual([site.title, site.text]));
  first.type('Saved page text', 'Only what matters');
  // Under another address, the student's own words stay with their title.
  first.type(/^Public webpage/, other.url);
  expect(shown()).toEqual([site.title, 'Only what matters']);
  await waitFor(() => expect(stored()).toMatchObject([{ url: other.url }]));
  first.close();

  const second = openPage();
  await waitFor(() => expect(shown(second)).toEqual([site.title, 'Only what matters']));
  await second.press('Capture');
  await waitFor(() => expect(shown(second)).toEqual([other.title, other.text]));
  await second.importPage('From a saved page')();
  expect(shown(second)).toEqual(['Snapshot', 'From a saved page']);
  await second.press('Capture');
  await waitFor(() => expect(shown(second)).toEqual([other.title, other.text]));
  // One that the student typed stays.
  second.type(/^Title/, 'My own title');
  await second.importPage('From a saved page')();
  expect(shown(second)).toEqual(['My own title', 'From a saved page']);
});

it('[S17] names the files that have to be chosen again, without those already saved', async () => {
  const { save, end } = slowSave();
  const first = openPage({ save });
  first.choose(pdf('one.pdf'));
  first.type(/^Title/, 'For the first one');
  first.choose(pdf('two.pdf'), pdf('three.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: { length: 3 } }]));
  first.save();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(stored()).toMatchObject([{ files: ['one.pdf', 'two.pdf', 'three.pdf'] }]);
  await end('worked');
  // The second one is being saved, and the page could close now.
  expect(stored()).toMatchObject([{ files: ['two.pdf', 'three.pdf'] }]);
  // The first one appears in the library, so the screen is drawn again.
  first.comeBack();
  expect(stored()).toMatchObject([{ files: ['two.pdf', 'three.pdf'] }]);
  await end('failed');
  expect(first.onSaved.mock.calls[0][1]).toBe(
    'The disk is full. Stopped at two.pdf. 2 remaining file(s) were not saved.',
  );
  // The library is open. The rest is still chosen when the student comes back.
  first.comeBack();
  expect(first.listed()).toEqual(['two.pdf', 'three.pdf']);
  expect(stored()).toMatchObject([{ fileTitle: '', files: ['two.pdf', 'three.pdf'] }]);
  // A title typed now is kept like any other.
  await first.press('Remove three.pdf');
  first.type(/^Title/, 'For the second one');
  expect(stored()).toMatchObject([{ files: ['two.pdf'], titles: ['For the second one'] }]);
  first.type(/^Title/, '');
  first.choose(pdf('three.pdf'));
  first.close();

  // The files are not here, so the link has nothing to replace.
  const second = openPage({ link: exam });
  await waitFor(() => expect(second.note()).toBe(exam.text));
  const both = '“two.pdf” and 1 more were chosen earlier but not saved. Choose them again.';
  second.on.getByText(both);
  expect(second.on.queryByRole('button', { name: 'Discard it' })).toBeNull();
  // Named until they are here again: also after another save, another screen and another page.
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledWith([item], undefined, false));
  second.comeBack();
  second.on.getByText(both);
  expect(second.openTab()).toBe('Files');
  expect(stored()).toMatchObject([{ text: '', files: ['two.pdf', 'three.pdf'] }]);
  second.choose(pdf('two.pdf'), pdf('another.pdf'));
  second.on.getByText(missing('three.pdf'));
  await waitFor(() =>
    expect(stored()).toMatchObject([{ files: ['two.pdf', 'another.pdf', 'three.pdf'] }]),
  );
  second.close();

  const third = openPage();
  await third.on.findByText(
    '“two.pdf” and 2 more were chosen earlier but not saved. Choose them again.',
  );
  third.choose(pdf('three.pdf'), pdf('another.pdf'), pdf('two.pdf'));
  expect(third.on.queryByText(/chosen earlier/)).toBeNull();
  // Taking one off the list again is the student's choice.
  await third.press('Remove two.pdf');
  expect(third.on.queryByText(/chosen earlier/)).toBeNull();
  expect(stored()).toMatchObject([{ files: ['three.pdf', 'another.pdf'] }]);
  third.close();

  const fourth = openPage();
  await fourth.on.findByText(/chosen earlier/);
  await fourth.press('Dismiss');
  expect(fourth.on.queryByText(/chosen earlier/)).toBeNull();
  expect(stored()).toEqual([]);
});

it('[S17] names missing files also while a link asks, and after its text has taken over', async () => {
  const first = openPage();
  first.write('Half-written');
  first.tab('Files');
  first.choose(pdf('scan.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['scan.pdf'] }]));
  first.close();

  const second = openPage({ link: exam });
  await second.on.findByText(/^A link brought new text: “Exam”\. What you started is still here/);
  second.on.getByText(missing('scan.pdf'));
  // Dismissed, only the file is forgotten.
  await second.press('Dismiss');
  expect(second.on.queryByText(missing('scan.pdf'))).toBeNull();
  expect(second.note()).toBe('Half-written');
  await waitFor(() => expect(stored()).toMatchObject([{ text: 'Half-written', files: [] }]));
  await second.press('Keep what I started');
  second.tab('Files');
  second.choose(pdf('scan.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['scan.pdf'] }]));
  second.close();

  const third = openPage({ link: exam });
  await third.on.findByText(/^A link brought new text: “Exam”/);
  third.save();
  await third.on.findByText(/^What you started is saved\. This text came from a link\./);
  expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  third.on.getByText(missing('scan.pdf'));
  expect(third.on.queryByText(EARLIER)).toBeNull();
  // The link's text is not the student's own yet.
  await waitFor(() => expect(stored()).toMatchObject([{ text: '', files: ['scan.pdf'] }]));
  third.type('Note', 'Changed');
  await waitFor(() => expect(stored()).toMatchObject([{ text: 'Changed', files: ['scan.pdf'] }]));
});

it('[S17] brings a captured page back with its address, and opens where there is something to see', async () => {
  const first = openPage();
  first.tab('Webpage');
  first.type(/Public webpage/, site.url);
  first.tab('Note');
  await waitFor(() => expect(stored()).toMatchObject([{ tab: 'note', url: site.url }]));
  first.close();

  const second = openPage();
  await waitFor(() => expect(second.value(/Public webpage/)).toBe(site.url));
  await second.press('Capture');
  await waitFor(() => expect(second.value('Saved page text')).toBe(site.text));
  second.tab('Files');
  await waitFor(() => expect(stored()).toMatchObject([{ tab: 'file', pageText: site.text }]));
  second.close();

  const third = openPage();
  await waitFor(() => expect(third.value('Saved page text')).toBe(site.text));
  expect(third.value(/^Title/)).toBe(site.title);
  const cut = 'Only the first 20,000 characters were captured. Check the website for the rest.';
  third.on.getByText(cut);
  // Another address: the first page's text must not be saved under it.
  third.type(/Public webpage/, 'https://example.test/b');
  expect(third.value('Saved page text')).toBe('');
  expect(third.on.queryByText(cut)).toBeNull();
  third.type(/Public webpage/, '');
  third.write('A note');
  third.tab('Files');
  await waitFor(() => expect(stored()).toMatchObject([{ tab: 'file', text: 'A note' }]));
  third.close();

  const fourth = openPage();
  await waitFor(() => expect(fourth.note()).toBe('A note'));
  // With something on two tabs, it opens on the one the student was on.
  fourth.tab('Webpage');
  fourth.type(/Public webpage/, site.url);
  await waitFor(() => expect(stored()).toMatchObject([{ tab: 'webpage', text: 'A note' }]));
  fourth.close();
  const fifth = openPage();
  await fifth.on.findByText(EARLIER);
  expect(fifth.openTab()).toBe('Webpage');
});

it.each([
  ['a title', 'Files', /^Title/],
  ['a title', 'Note', /^Title/],
  ['a title', 'Webpage', /^Title/],
  ['an address', 'Webpage', /^Public webpage/],
  ['the text of a page', 'Webpage', 'Saved page text'],
])('[S17] brings back what was started, also if it is only %s (%s)', async (_what, tab, name) => {
  const first = openPage();
  first.tab(tab);
  first.type(name, ' ');
  await wait();
  expect(stored()).toEqual([]);
  first.type(name, 'Only this');
  await waitFor(() => expect(stored()).toHaveLength(1));
  first.close();
  const second = openPage();
  await second.on.findByText(EARLIER);
  expect([second.openTab(), second.value(name)]).toEqual([tab, 'Only this']);
  await second.press('Discard it');
  expect(second.value(name)).toBe('');
  expect(stored()).toEqual([]);
});

it('[S17] forgets a note the student discards or empties', async () => {
  const first = openPage();
  first.write('Half-written', 'Lab report');
  await waitFor(() => expect(stored()).toHaveLength(1));
  first.close();
  const second = openPage();
  await second.on.findByText(EARLIER);
  second.tab('Files');
  // Said only where it is.
  expect(second.on.queryByText(EARLIER)).toBeNull();
  second.choose(pdf('scan.pdf'));
  second.tab('Note');
  await second.press('Discard it');
  // The file was not started earlier.
  second.tab('Files');
  expect(second.listed()).toEqual(['scan.pdf']);
  expect(stored()).toMatchObject([{ text: '', title: '', files: ['scan.pdf'] }]);
  await second.press('Remove scan.pdf');
  second.tab('Note');
  expect([second.note(), second.value(/^Title/)]).toEqual(['', '']);
  expect(second.on.queryByText(EARLIER)).toBeNull();
  expect(stored()).toEqual([]);

  // The next one is protected from other pages in the same way.
  second.write('Another one');
  await waitFor(() => expect(table.held()).toHaveLength(1));
  await waitFor(() => expect(stored()).toHaveLength(1));
  second.close();
  const third = openPage();
  await third.on.findByText(EARLIER);
  third.type('Note', ' ');
  expect(third.on.queryByText(EARLIER)).toBeNull();
  expect(stored()).toEqual([]);
  // What follows is new.
  third.type('Note', 'New');
  expect(third.on.queryByText(EARLIER)).toBeNull();
});

it('[S17] discards what was typed and forgets a file with a button of its own', async () => {
  const first = openPage();
  first.write('Two hours of lecture notes', 'Lecture 12');
  first.tab('Webpage');
  first.type(/Public webpage/, site.url);
  first.tab('Files');
  first.choose(pdf('scan.pdf'));
  first.type(/^Title/, 'Whiteboard');
  first.tab('Note');
  await waitFor(() => expect(stored()).toMatchObject([{ tab: 'note', url: site.url }]));
  first.close();

  const second = openPage();
  await second.on.findByText(EARLIER);
  second.on.getByText(missing('scan.pdf'));
  // The second click of a double click on another button does nothing here.
  const twice = (name: string) =>
    fireEvent.click(second.on.getByRole('button', { name }), { detail: 2 });
  twice('Dismiss');
  twice('Discard it');
  second.on.getByText(missing('scan.pdf'));
  // The file is named. That is not called started as well.
  second.tab('Files');
  expect(second.value(/^Title/)).toBe('');
  expect(second.on.queryByText(EARLIER)).toBeNull();
  second.tab('Note');
  await second.press('Dismiss');
  expect(document.activeElement?.tagName).toBe('H1');
  expect([second.note(), second.value(/^Title/)]).toEqual([
    'Two hours of lecture notes',
    'Lecture 12',
  ]);
  expect(second.on.queryByText(missing('scan.pdf'))).toBeNull();
  // Its title goes with it.
  expect(stored()).toMatchObject([
    { text: 'Two hours of lecture notes', fileTitle: '', files: [] },
  ]);

  // What was typed on another tab is let go there.
  await second.press('Discard it');
  expect([second.note(), second.value(/^Title/)]).toEqual(['', '']);
  second.tab('Webpage');
  second.on.getByText(EARLIER);
  expect(second.value(/Public webpage/)).toBe(site.url);
  await second.press('Discard it');
  expect(second.value(/Public webpage/)).toBe('');
  expect(stored()).toEqual([]);
});

it('[S17] asks for each missing file once, and never for one that cannot be saved', async () => {
  const first = openPage();
  const photo = new File(['heic'], 'IMG_0042.HEIC', { type: 'image/heic' });
  first.choose(photo);
  await wait();
  expect(stored()).toEqual([]);
  const slides = (term: string) =>
    new File([`%PDF-1.4 ${term}`], 'slides.pdf', { type: 'application/pdf', lastModified: 1 });
  first.choose(slides('Semester 5'), slides('Semester 4, repeated'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['slides.pdf', 'slides.pdf'] }]));
  first.close();

  const second = openPage();
  await second.on.findByText(/^“slides\.pdf” and 1 more were chosen earlier/);
  second.choose(slides('Semester 5'));
  second.on.getByText(missing('slides.pdf'));
  // The same one picked again by mistake is not the other one.
  second.choose(slides('Semester 5'));
  expect(second.listed()).toEqual(['slides.pdf']);
  second.on.getByText(missing('slides.pdf'));
  second.choose(slides('Semester 4, repeated'));
  expect(second.on.queryByText(/chosen earlier/)).toBeNull();
});

it('[S17] shows a save that is still running when the student is back on Add', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save });
  page.write('Half-written', 'Lab report');
  page.save();
  page.leave();
  page.comeBack();
  const button = page.on.getByRole<HTMLButtonElement>('button', { name: 'Saving…' });
  expect([page.note(), button.disabled]).toEqual(['Half-written', true]);
  fireEvent.submit(button.closest('form')!);
  await end('failed');
  // It is said here, where the student is.
  expect(page.on.getByRole('alert').textContent).toBe('The disk is full.');
  expect(page.onFailed).not.toHaveBeenCalled();
  expect([page.note(), page.value(/^Title/)]).toEqual(['Half-written', 'Lab report']);

  // A link that comes meanwhile gets its turn, though the save began on the screen before.
  page.save();
  page.leave();
  page.comeBack(exam);
  await page.on.findByText(/^A link brought new text: “Exam”/);
  await end('worked');
  await page.on.findByText(/^What you started is saved\. This text came from a link\./);
  expect(page.note()).toBe(exam.text);
  expect(page.onSaved).toHaveBeenCalledExactlyOnceWith([item], undefined, true);
  expect(save).toHaveBeenCalledTimes(2);
});

it('[S17] goes on with files and folders while the student looks at another screen', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save });
  // A batch that stops halfway. The rest is still here, not only its names.
  page.choose(pdf('one.pdf'), pdf('two.pdf'), pdf('three.pdf'));
  page.save();
  page.leave();
  await end('worked');
  await end('failed');
  expect(page.onSaved.mock.lastCall![1]).toBe(
    'The disk is full. Stopped at two.pdf. 2 remaining file(s) were not saved.',
  );
  page.comeBack();
  expect(page.listed()).toEqual(['two.pdf', 'three.pdf']);
  expect(page.on.queryByText(/chosen earlier/)).toBeNull();

  // Files beside a note that is being saved, with a folder that is still being read.
  const read = page.drop('Semester 5', pdf('four.pdf'));
  page.on.getByText('Reading the folder…');
  page.write('A note');
  page.save();
  page.leave();
  await end('worked');
  await read();
  expect(stored()).toMatchObject([{ files: ['two.pdf', 'three.pdf', 'four.pdf'] }]);
  page.comeBack();
  expect([page.openTab(), page.listed()]).toEqual(['Files', ['two.pdf', 'three.pdf', 'four.pdf']]);
  page.on.getByText('From “Semester 5”: 1 file ready to save.');
  page.on.getByText('3 files selected');
});

it('[S17] adds files picked in the browser’s own window, whichever tab is open by then', async () => {
  const old = openPage();
  old.write('From last week');
  await waitFor(() => expect(stored()).toHaveLength(1));
  await wait();
  const other = openPage();
  other.write('Still open');
  await waitFor(() => expect(stored()).toHaveLength(2));
  old.close();

  // Add shows the older note after a moment. The student is choosing files by then.
  const page = openPage();
  const picker = page.on.getByLabelText('Choose files to save');
  await waitFor(() => expect(page.note()).toBe('From last week'), { timeout: 1500 });
  expect(page.on.queryByRole('button', { name: /^Choose files or drop them here/ })).toBeNull();
  expect(picker.matches('[hidden]')).toBe(true);
  fireEvent.change(picker, { target: { files: [pdf('scan.pdf')] } });
  expect([page.openTab(), page.listed()]).toEqual(['Files', ['scan.pdf']]);
  expect(picker.matches('[hidden]')).toBe(false);
  page.tab('Note');
  expect(page.note()).toBe('From last week');
  page.close();

  // A folder too. jsdom cannot pick one, so the test says that it can.
  Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', {
    configurable: true,
    value: false,
  });
  try {
    const next = openPage();
    const folder = next.on.getByLabelText('Choose a folder to save');
    next.tab('Note');
    fireEvent.change(folder, { target: { files: [pdf('slides.pdf')] } });
    expect([next.openTab(), next.listed()]).toEqual(['Files', ['slides.pdf']]);
  } finally {
    Reflect.deleteProperty(HTMLInputElement.prototype, 'webkitdirectory');
  }
});

it('[S17] a link’s text takes its own tab only, and says nothing that is not true', async () => {
  const asks = /^A link brought new text: “Exam”\./;
  const here = /What you started is still here/;
  const page = openPage();
  page.choose(pdf('one.pdf'), plain('notes.txt'));
  page.write('Half-written');
  page.tab('Webpage');
  page.type(/^Public webpage/, site.url);
  await waitFor(() => expect(stored()).toHaveLength(1));
  page.leave();
  page.comeBack(exam);
  // There is no need to look for an earlier note first.
  page.on.getByText(here);
  await page.press('Use the new text');
  expect([page.openTab(), page.note(), page.value(/^Title/)]).toEqual([
    'Note',
    exam.text,
    exam.title,
  ]);
  // The rest is kept for the next page too, and the link's text is not the student's own yet.
  expect(stored()).toMatchObject([{ text: '', url: site.url, files: ['one.pdf'] }]);
  // Its notice goes with it.
  page.on.getByText(/^This text came from a link/);
  page.type('Note', '');
  page.type(/^Title/, '');
  page.type('Note', 'My own words');
  expect(page.on.queryByText(/^This text came from a link/)).toBeNull();
  page.type('Note', '');
  page.tab('Webpage');
  expect(page.value(/^Public webpage/)).toBe(site.url);
  page.type(/^Public webpage/, '');

  // Not everything was saved, so that is not said either.
  page.tab('Files');
  expect(page.listed()).toEqual(['one.pdf', 'notes.txt']);
  page.comeBack(exam);
  await page.on.findByText(here);
  page.save();
  await page.on.findByText(/^This text came from a link/);
  expect(page.onSaved.mock.lastCall!.slice(1)).toEqual([
    expect.stringMatching(/ 1 remaining file\(s\) were not saved\.$/),
    true,
  ]);
  page.type('Note', '');
  page.type(/^Title/, '');

  // Nothing is left to keep.
  page.tab('Files');
  page.choose(pdf('two.pdf'));
  page.comeBack(exam);
  await page.on.findByText(here);
  await page.press('Remove two.pdf');
  expect(page.on.getByText(asks).textContent).toBe('A link brought new text: “Exam”.');
  await page.press('Leave it out');
  expect(page.on.queryByText(asks)).toBeNull();
  page.tab('Note');
  expect(page.note()).toBe('');
});

it('[S17] a share asks before it replaces a started note, and gets its turn after a save', async () => {
  const share = shareSheet();
  const first = openPage();
  first.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  first.close();

  await share({ title: 'Mess timings', text: 'Dinner is from 7:30 pm.' });
  const second = openPage();
  await second.on.findByText(/^You shared “Mess timings”\. What you started is still here/);
  expect(second.note()).toBe('Half-written');
  second.leave();
  second.comeBack();
  await second.press('Use what I shared');
  expect(second.note()).toBe('Dinner is from 7:30 pm.');
  second.on.getByText('The shared text is ready. Check it, then save locally.');
  // Not the student's own yet.
  expect(stored()).toEqual([]);
  second.type('Note', 'Dinner is from 7:30 pm. Bring the card.');
  await waitFor(() => expect(stored()).toHaveLength(1));
  second.close();

  await share({ text: 'https://example.org/notice' });
  const third = openPage();
  await third.on.findByText(/^You shared “https:\/\/example\.org\/notice”\./);
  third.save();
  await third.on.findByText(
    'What you started is saved. The shared text is ready. Check it, then save locally.',
  );
  expect(third.onSaved).toHaveBeenCalledWith([item], undefined, true);
  expect(third.value(/Public webpage/)).toBe('https://example.org/notice');
  expect(stored()).toEqual([]);
  third.type(/Public webpage/, 'https://example.org/notice?page=2');
  await waitFor(() =>
    expect(stored()).toMatchObject([{ url: 'https://example.org/notice?page=2' }]),
  );

  // Each notice goes with the text it is about.
  third.comeBack(exam);
  await third.press('Use the new text');
  third.on.getByText(/^This text came from a link\./);
  expect(third.on.queryByText(/^What you started is saved\./)).toBeNull();
  third.type('Note', 'Changed');
  await waitFor(() => expect(stored()).toMatchObject([{ text: 'Changed' }]));
  third.close();
  await share({ text: 'Dinner is late today.' });
  const fourth = openPage({ link: exam });
  // The link came last, so it asks first. Neither is lost.
  await fourth.press('Use the new text');
  fourth.comeBack();
  await fourth.press('Use what I shared');
  expect(fourth.note()).toBe('Dinner is late today.');
  expect(fourth.on.queryByText(/^This text came from a link\./)).toBeNull();
});

it('[S17] a shared page fills in Webpage only, and is not the student’s own yet', async () => {
  const share = shareSheet();
  await share({ title: 'Mess timings', text: 'Dinner is from 7:30 pm.', url: site.url });
  const page = openPage();
  await waitFor(() => expect(page.openTab()).toBe('Webpage'));
  expect([/^Title/, /^Public webpage/, 'Saved page text'].map(page.value)).toEqual([
    'Mess timings',
    site.url,
    'Dinner is from 7:30 pm.',
  ]);
  page.tab('Note');
  expect([page.value(/^Title/), page.note()]).toEqual(['', '']);
  page.tab('Files');
  expect(page.value(/^Title/)).toBe('');
  // Looking at the other tabs changes nothing.
  await wait();
  expect(stored()).toEqual([]);

  // It takes the place of a captured page, with all that is said about that one.
  page.tab('Webpage');
  await page.press('Capture');
  await page.on.findByText(/^Only the first 20,000 characters/);
  await waitFor(() => expect(stored()).toHaveLength(1));
  page.close();
  await share({ text: 'Dinner is late today.', url: 'https://example.org/mess' });
  const next = openPage();
  await next.press('Use what I shared');
  expect(next.value('Saved page text')).toBe('Dinner is late today.');
  expect(next.on.queryByText(/^Only the first 20,000 characters/)).toBeNull();
  next.type(/^Public webpage/, 'https://example.org/mess?day=2');
  expect(next.value('Saved page text')).toBe('Dinner is late today.');
});

it('[S17] a share waits while the student looks at another screen', async () => {
  const share = shareSheet();
  const first = openPage();
  first.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));

  // Add waits for the first page, which stays open. The student does not.
  await share({ title: 'Mess timings', text: 'Dinner is from 7:30 pm.' });
  const { save, end } = slowSave();
  const second = openPage({ save });
  await wait(100);
  expect(second.note()).toBeUndefined();
  second.leave();
  await wait();
  second.comeBack();
  await waitFor(() => expect(second.note()).toBe('Dinner is from 7:30 pm.'), { timeout: 1500 });
  second.close();
  first.close();

  // It asks, and the student saves the note and leaves before that is done.
  await share({ title: 'Mess timings', text: 'Dinner is from 7:30 pm.' });
  const third = openPage({ save });
  await third.on.findByText(/^You shared “Mess timings”/);
  third.save();
  third.leave();
  await end('worked');
  third.comeBack();
  await waitFor(() => expect(third.note()).toBe('Dinner is from 7:30 pm.'));

  // Shared files that are saved in part: the rest is still here, and kept though nothing was changed.
  third.close();
  await share({}, pdf('one.pdf'), pdf('two.pdf'));
  const fourth = openPage({ save });
  await waitFor(() => expect(fourth.listed()).toEqual(['one.pdf', 'two.pdf']));
  expect(stored()).toEqual([]);
  fourth.save();
  fourth.leave();
  await end('worked');
  await end('failed');
  fourth.comeBack();
  expect(fourth.listed()).toEqual(['two.pdf']);
  expect(stored()).toMatchObject([{ files: ['two.pdf'] }]);
  // The same file shared again is here again.
  fourth.close();
  await share({}, pdf('two.pdf'));
  const fifth = openPage();
  await waitFor(() => expect(fifth.listed()).toEqual(['two.pdf']));
  expect(fifth.on.queryByText(/chosen earlier/)).toBeNull();
  // Changed, it is the student's own.
  await waitFor(() => expect(stored()).toEqual([]));
  fifth.choose(pdf('three.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['two.pdf', 'three.pdf'] }]));
});

it.each(['used', 'blocked'])(
  '[S17] says once that a share is no longer there (%s)',
  async (why) => {
    shareSheet();
    if (why === 'blocked')
      vi.stubGlobal('caches', {
        open: () => Promise.reject(new DOMException('', 'SecurityError')),
      });
    window.location.hash = '#/add?share=1';
    const page = openPage();
    const gone = 'The shared item is no longer here. Share it again, or choose it below.';
    await page.on.findByText(gone);
    expect(window.location.hash).toBe('#/add');
    page.write('What I remember of it');
    page.on.getByText(gone);
    page.leave();
    page.comeBack();
    await wait();
    expect(page.on.queryByText(gone)).toBeNull();
  },
);

it('[S17] a missing file that is shared is here again, with its title', async () => {
  const share = shareSheet();
  // In jsdom, all that is left of a shared file's content is “[object Blob]”: 13 characters.
  const scan = new File(['%PDF-1.4 scan'], 'scan.pdf', { type: 'application/pdf' });
  const first = openPage();
  first.choose(scan);
  first.type(/^Title/, 'Whiteboard');
  await waitFor(() => expect(stored()).toMatchObject([{ titles: ['Whiteboard'] }]));
  first.close();
  await share({}, scan);
  const second = openPage();
  await waitFor(() => expect(second.listed()).toEqual(['scan.pdf']));
  expect(second.value(/^Title/)).toBe('Whiteboard');
  expect(second.on.queryByText(/chosen earlier/)).toBeNull();
  // With its title it is the student's own.
  await waitFor(() =>
    expect(stored()).toMatchObject([{ files: ['scan.pdf'], titles: ['Whiteboard'] }]),
  );
});

it('[S17] a share asks when a page is being read, and is not mixed with it', async () => {
  const share = shareSheet();
  // Another tab is open, so a new page waits a moment before it shows the share.
  const other = openPage();
  other.write('In another tab');
  await waitFor(() => expect(stored()).toHaveLength(1));
  await share({ title: 'Mess timings', url: 'https://example.test/mess' });
  const page = openPage();
  page.tab('Webpage');
  const read = page.importPage('Lecture notes');
  await page.on.findByText('You shared “Mess timings”.', {}, { timeout: 2000 });
  await read();
  const shown = [/^Title/, /^Public webpage/, 'Saved page text'].map((name) => page.value(name));
  expect(shown).toEqual(['Snapshot', '', 'Lecture notes']);
  await page.press('Use what I shared');
  expect(page.value(/^Public webpage/)).toBe('https://example.test/mess');
  expect(page.value('Saved page text')).not.toBe('Lecture notes');
});

it('[S17] a double click answers one question, not also the next one', async () => {
  const share = shareSheet();
  const both = async () => {
    await share({ title: 'Mess timings', text: 'Dinner is from 7:30 pm.' });
    const page = openPage();
    page.write('Half-written');
    await page.on.findByText(/^You shared “Mess timings”/);
    page.comeBack(exam);
    await page.on.findByText(/^A link brought new text/);
    return page;
  };
  /** The question changes under the pointer, between the two clicks. */
  const twice = (page: ReturnType<typeof openPage>, name: string, next = name) => {
    fireEvent.click(page.on.getByRole('button', { name }), { detail: 1 });
    fireEvent.click(page.on.getByRole('button', { name: next }), { detail: 2 });
  };
  const first = await both();
  twice(first, 'Keep what I started');
  first.on.getByText(/^You shared “Mess timings”/);
  first.type('Note', '');
  first.close();

  const second = await both();
  twice(second, 'Use the new text', 'Use what I shared');
  second.on.getByText(/^You shared “Mess timings”/);
  expect(second.note()).toBe(exam.text);
});

it('[S17] lets go of all chosen files at once', async () => {
  const page = openPage();
  page.choose(pdf('one.pdf'));
  page.type(/^Title/, 'Mine');
  expect(page.on.queryByRole('button', { name: 'Remove all' })).toBeNull();
  await page.drop('Wrong folder', pdf('old.pdf'), pdf('older.pdf'), plain('list.txt'))();
  page.on.getByText(/^From “Wrong folder”: 2 files ready to save, 1 skipped\./);
  await page.drop('Nothing to save', plain('notes.txt'))();
  page.on.getByText(/^From “Nothing to save”: 0 files ready to save, 1 skipped\./);
  page.leave();
  page.comeBack();
  expect(page.listed()).toEqual(['one.pdf', 'old.pdf', 'older.pdf']);
  await page.press('Remove all');
  expect(page.listed()).toEqual([]);
  expect(page.on.queryByText(/Wrong folder|Nothing to save/)).toBeNull();
  expect(document.activeElement).toBe(page.on.getByRole('button', { name: /^Choose files or/ }));
  // Files only: what was typed stays.
  expect(page.value(/^Title/)).toBe('Mine');
  page.type(/^Title/, '');
  expect(stored()).toEqual([]);
});

it('[S17] says which file stops a batch, and nothing that is not true', async () => {
  // What the library reports when the browser gives up on a save.
  const problem = new AppOperationError({
    code: 'STORAGE_FAILED',
    message: 'Transaction aborted',
    retryable: true,
  });
  const save = vi.fn(async (_input: SaveInput) => item);
  const page = openPage({ save });
  page.choose(pdf('one.pdf'), pdf('two.pdf'));
  save.mockRejectedValueOnce(problem);
  page.save();
  const alert = await page.on.findByRole('alert');
  expect(alert.textContent).toBe('Could not save to this device. Try again. Stopped at one.pdf.');
  save.mockResolvedValueOnce(item).mockRejectedValueOnce(problem);
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(1));
  expect(page.onSaved.mock.calls[0][1]).toBe(
    'Could not save to this device. Try again. Stopped at two.pdf. 1 remaining file(s) were not saved.',
  );
  // Files on another tab have nothing to do with a note that fails.
  page.comeBack();
  page.choose(pdf('three.pdf'));
  page.write('Half-written');
  save.mockRejectedValueOnce(problem);
  page.save();
  expect((await page.on.findByRole('alert')).textContent).toBe(
    'Could not save to this device. Try again.',
  );
});

it('[S17] says it where the student is when shared files do not fit, and keeps them on Add', async () => {
  let answer = (_quota: number) => {};
  const estimate = () =>
    new Promise((resolve) => (answer = (quota) => resolve({ quota, usage: 0 })));
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { estimate } });
  const share = shareSheet();
  try {
    await share({}, pdf('one.pdf'));
    const first = openPage();
    await waitFor(() => expect(first.listed()).toEqual(['one.pdf']));
    first.save();
    first.leave();
    await act(async () => answer(1));
    expect(first.onFailed.mock.calls).toEqual([
      [expect.stringMatching(/^What you were saving on Add is not saved yet\. These files need/)],
    ]);
    await waitFor(() => expect(stored()).toMatchObject([{ files: ['one.pdf'] }]));
    first.comeBack();
    expect(first.listed()).toEqual(['one.pdf']);
    await first.press('Remove one.pdf');
    first.close();

    await share({}, pdf('two.pdf'));
    const second = openPage();
    await waitFor(() => expect(second.listed()).toEqual(['two.pdf']));
    second.save();
    await act(async () => answer(1));
    expect(second.on.getByRole('alert').textContent).toMatch(/^These files need/);
    expect(second.onFailed).not.toHaveBeenCalled();
    await wait();
    expect(stored()).toMatchObject([{ files: ['two.pdf'] }]);
  } finally {
    Reflect.deleteProperty(navigator, 'storage');
  }
});

it('[S17] each notice goes with the text it is about', async () => {
  const fromLink = /^This text came from a link\./;
  const fromShare = /^The shared text is ready\./;
  const share = shareSheet();
  const first = openPage();
  first.tab('Note');
  first.save();
  await first.on.findByRole('alert');
  first.tab('Webpage');
  expect(first.on.queryByRole('alert')).toBeNull();
  first.tab('Note');
  first.save();
  await first.on.findByRole('alert');
  first.comeBack(exam);
  first.on.getByText(fromLink);
  expect(first.on.queryByText(fromShare)).toBeNull();
  expect(first.on.queryByRole('alert')).toBeNull();
  first.tab('Files');
  expect(first.on.queryByText(fromLink)).toBeNull();
  first.choose(pdf('one.pdf'));
  first.save();
  await waitFor(() => expect(first.onSaved).toHaveBeenCalledTimes(1));
  // The link's text is still here, and so is its notice.
  first.comeBack();
  first.on.getByText(fromLink);
  first.tab('Files');
  first.choose(pdf('two.pdf'));
  first.tab('Note');
  first.save();
  await waitFor(() => expect(first.onSaved).toHaveBeenCalledTimes(2));
  first.comeBack();
  first.tab('Note');
  expect(first.on.queryByText(fromLink)).toBeNull();
  first.tab('Files');
  await first.press('Remove two.pdf');
  first.close();

  await share({ text: 'Dinner is from 7:30 pm.' });
  const second = openPage();
  await second.on.findByText(fromShare);
  second.leave();
  second.comeBack();
  second.on.getByText(fromShare);
  second.tab('Files');
  second.choose(pdf('two.pdf'));
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledTimes(1));
  // As with a link's.
  second.comeBack();
  second.on.getByText(fromShare);
  second.tab('Files');
  second.choose(pdf('three.pdf'));
  second.tab('Note');
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledTimes(2));
  second.comeBack();
  expect(second.listed()).toEqual(['three.pdf']);
  expect(second.on.queryByText(fromShare)).toBeNull();
  await second.press('Remove three.pdf');
  second.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  second.close();

  const third = openPage();
  await third.on.findByText(EARLIER);
  paste('Pasted');
  third.on.getByText(/^Pasted text added to a note\./);
  await third.press('Discard it');
  expect(third.on.queryByText(/^Pasted text added to a note\./)).toBeNull();
  // Files beside it do not keep it, and the student can also empty the note by hand.
  third.choose(pdf('four.pdf'));
  paste('Pasted again');
  third.tab('Files');
  expect(third.on.queryByText(/^Pasted text added to a note\./)).toBeNull();
  third.tab('Note');
  third.on.getByText(/^Pasted text added to a note\./);
  third.type('Note', '');
  expect(third.on.queryByText(/^Pasted text added to a note\./)).toBeNull();
  // A pasted file can go while the one before it stays.
  paste('', new File(['1'], 'image.png', { type: 'image/png' }));
  third.on.getByText(/^Pasted file added\./);
  await third.press('Remove image.png');
  expect(third.listed()).toEqual(['four.pdf']);
  expect(third.on.queryByText(/^Pasted file added\./)).toBeNull();
});

it('[S17] does nothing else while a page is being read, and keeps it', async () => {
  const save = vi.fn(async (_input: SaveInput) => item);
  const page = openPage({ save });
  page.write('A note');
  page.tab('Webpage');
  page.type(/^Public webpage/, site.url);
  page.type('Saved page text', 'Old text');
  const read = page.importPage('A long page');
  const closed = () =>
    [
      ...page.on.getAllByRole('tab'),
      page.on.getByRole('button', { name: 'Save locally' }),
      page.on.getByLabelText('Import an HTML or PDF snapshot'),
      page.on.getByRole('textbox', { name: /^Public webpage/ }),
      page.on.getByRole('textbox', { name: 'Saved page text' }),
    ].filter((one) => one.matches(':disabled, [readonly]')).length;
  expect(closed()).toBe(7);
  page.save();
  paste('Pasted');
  await wait();
  expect(save).not.toHaveBeenCalled();
  // The student can look at another screen meanwhile.
  page.leave();
  await read();
  expect(stored()).toMatchObject([{ text: 'A note', pageText: 'A long page' }]);
  page.comeBack();
  expect([page.openTab(), page.value('Saved page text')]).toEqual(['Webpage', 'A long page']);
  page.on.getByText(/^Only the first 20,000 characters of this snapshot/);
  expect(closed()).toBe(0);
});

it('[S17] keeps what a folder brings while a save is running', async () => {
  const { save, end } = slowSave();
  const page = openPage({ save });
  const folders = () => page.on.queryAllByText(/^From “/).map((line) => line.textContent);
  const slides = plain('slides.key');
  const logged = vi.spyOn(console, 'error');
  page.choose(pdf('one.pdf'), pdf('last.pdf'));
  // Nothing in this folder can be saved, and one file cannot even be read.
  await page.drop('Old', slides, pdf('locked.pdf'))();
  page.leave();
  page.comeBack();
  expect(folders()).toEqual(['From “Old”: 0 files ready to save, 2 skipped.']);
  page.on.getByText('“locked.pdf” could not be read.');
  const read = page.drop('Semester 5', pdf('two.pdf'));
  page.save();
  await read();
  expect(page.listed()).toEqual(['one.pdf', 'last.pdf', 'two.pdf']);
  expect(folders()).toEqual([
    'From “Old”: 0 files ready to save, 2 skipped.',
    'From “Semester 5”: 1 file ready to save.',
  ]);
  expect(logged).not.toHaveBeenCalled();
  await end('worked');
  // The page could close before the next one is saved.
  expect(stored()).toMatchObject([{ files: ['last.pdf', 'two.pdf'] }]);
  await end('worked');
  expect(page.onSaved).toHaveBeenCalledWith(
    [item, item],
    '2 file(s) from the folder were skipped. The files you chose on Add are not saved yet.',
    false,
  );
  page.comeBack();
  expect(page.listed()).toEqual(['two.pdf']);
  expect(folders()).toEqual(['From “Semester 5”: 1 file ready to save.']);
  expect(stored()).toMatchObject([{ files: ['two.pdf'] }]);

  // A folder that brought nothing is not mentioned on the next visit, once nothing else is here.
  await page.drop('Old', slides)();
  await page.press('Remove two.pdf');
  expect(folders()).toEqual(['From “Old”: 0 files ready to save, 1 skipped.']);
  page.leave();
  page.comeBack();
  expect(folders()).toEqual([]);
});

it('[S17] a saved note leaves the files beside it as they are, and says nothing else of them', async () => {
  const one = pdf('one.pdf');
  const page = openPage();
  // The same file twice, as from two windows, is one file.
  page.choose(one, one, plain('notes.txt'));
  await page.drop('Semester 5', pdf('two.pdf'), plain('list.txt'))();
  page.write('A note');
  page.save();
  await waitFor(() =>
    expect(page.onSaved).toHaveBeenCalledWith(
      [item],
      'The files you chose on Add are not saved yet.',
      false,
    ),
  );
  page.comeBack();
  expect(page.listed()).toEqual(['one.pdf', 'notes.txt', 'two.pdf']);
  page.on.getByText('From “Semester 5”: 1 file ready to save, 1 skipped.');

  // One that was saved and is chosen again is not saved yet.
  page.save();
  await waitFor(() => expect(page.onSaved).toHaveBeenCalledTimes(2));
  page.comeBack();
  expect([page.listed(), stored()]).toEqual([[], []]);
  page.choose(one);
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['one.pdf'] }]));
});

it('[S17] shared files take the place of chosen ones only when the student says so', async () => {
  const share = shareSheet();
  await share({}, pdf('shared.pdf'));
  const first = openPage();
  first.write('A note');
  first.tab('Files');
  // Chosen before the browser has handed over the share.
  first.choose(pdf('one.pdf'));
  await first.drop('Old', plain('list.txt'))();
  first.on.getByText('From “Old”: 0 files ready to save, 1 skipped.');
  first.type(/^Title/, 'For the first one');
  await first.on.findByText(/^You shared “shared\.pdf”\. What you started is still here\./);
  expect(first.listed()).toEqual(['one.pdf']);
  await first.press('Use what I shared');
  expect([first.listed(), first.value(/^Title/)]).toEqual([['shared.pdf'], '']);
  expect(first.on.queryByText(/^From “Old”/)).toBeNull();
  // The note beside them stays, and only that is kept.
  expect(stored()).toMatchObject([{ text: 'A note', fileTitle: '', files: [] }]);
  first.tab('Note');
  expect(first.note()).toBe('A note');
  // Saving here would save the note, so nothing is said of the files.
  expect(first.on.queryByText(/^The shared files are ready\./)).toBeNull();
  first.tab('Files');
  first.on.getByText(/^The shared files are ready\./);
  await first.press('Remove shared.pdf');
  expect(first.on.queryByText(/^The shared files are ready\./)).toBeNull();
  first.tab('Note');
  first.write('');
  first.close();

  // Saving a note beside them does not make them the student's own. Adding one more does.
  await share({}, pdf('shared.pdf'));
  const second = openPage();
  await waitFor(() => expect(second.listed()).toEqual(['shared.pdf']));
  second.write('A note');
  second.save();
  await waitFor(() => expect(second.onSaved).toHaveBeenCalledTimes(1));
  second.comeBack();
  expect(second.listed()).toEqual(['shared.pdf']);
  expect(stored()).toEqual([]);
  second.choose(pdf('one.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['shared.pdf', 'one.pdf'] }]));
  // So does a title, and another file in its place.
  await second.press('Remove one.pdf');
  expect(stored()).toEqual([]);
  second.type(/^Title/, 'Slides');
  await waitFor(() =>
    expect(stored()).toMatchObject([{ files: ['shared.pdf'], titles: ['Slides'] }]),
  );
  second.type(/^Title/, '');
  expect(stored()).toEqual([]);
  await second.press('Remove shared.pdf');
  second.choose(pdf('one.pdf'));
  await waitFor(() => expect(stored()).toMatchObject([{ files: ['one.pdf'] }]));
  second.close();
  storage.clear();

  // Beside a link's text, neither is the student's own. Taking one of two files away is a choice.
  await share({}, pdf('first.pdf'), pdf('second.pdf'));
  const third = openPage({ link: exam });
  await third.press('Use what I shared');
  expect([third.openTab(), third.listed()]).toEqual(['Files', ['first.pdf', 'second.pdf']]);
  await wait();
  expect(stored()).toEqual([]);
  await third.press('Remove first.pdf');
  await waitFor(() => expect(stored()).toMatchObject([{ text: '', files: ['second.pdf'] }]));
});

it('[S17] full, unreadable or blocked storage never gets in the way', async () => {
  // Not readable, for example from another version. Nothing else in the storage is touched.
  const texts = { fileTitle: '', title: '', url: '', pageTitle: '', pageText: '' };
  const note = { tab: 'note', text: 'Readable', ...texts, captureNotice: '', files: [], at: 1 };
  const broken = [
    { tab: 'page' },
    ...['text', 'captureNotice', ...Object.keys(texts)].map((name) => ({ [name]: 1 })),
    { files: 'a.pdf' },
    ...[{ name: 1 }, { size: '1' }, { title: 1 }].map((change) => ({
      files: [{ name: 'a.pdf', size: 1, title: '', ...change }],
    })),
    { captured: { url: 1, title: '' } },
    { captured: { url: '', title: 1 } },
    { at: '1' },
  ];
  const put = (change: object, i = 0) =>
    storage.setItem(`anyrecall:unsaved:${i}`, JSON.stringify({ ...note, ...change }));
  // Without a fault it is brought back.
  put({ captured: { url: '', title: '' }, files: [{ name: 'a.pdf', size: 1, title: '' }] });
  const readable = openPage();
  await waitFor(() => expect(readable.note()).toBe('Readable'));
  await readable.press('Dismiss');
  await readable.press('Discard it');
  readable.close();
  broken.forEach(put);
  storage.setItem('anyrecall:unsaved:text', 'not JSON');
  storage.setItem('anyrecall:search-model', 'gemma');
  const first = openPage({ link: exam });
  await waitFor(() => expect(first.note()).toBe(exam.text));
  expect(Object.keys(storage)).toEqual(['anyrecall:search-model']);

  // A text too long for the storage: the copy from before it stays.
  first.type('Note', 'Short');
  await waitFor(() => expect(stored()).toHaveLength(1));
  const full = vi.spyOn(Object.getPrototypeOf(storage), 'setItem').mockImplementation(() => {
    throw new DOMException('Full.', 'QuotaExceededError');
  });
  first.type('Note', 'Far too long');
  expect(full).toHaveBeenCalled();
  expect(first.note()).toBe('Far too long');
  expect(stored()).toMatchObject([{ text: 'Short' }]);
  full.mockRestore();
  first.close();

  // Without locks, or with the storage blocked, a link does not wait and Add works as before.
  Reflect.deleteProperty(navigator, 'locks');
  const plain = (link: SaveLink) => {
    const memory: React.RefObject<AddDraft | undefined> = { current: undefined };
    const container = document.body.appendChild(document.createElement('div'));
    const add = { repository: { save: async () => item }, capture: {} as CaptureService };
    render(<Add {...add} draft={memory} link={link} onSaved={() => {}} />, { container });
    const note = within(container).getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
    expect(note.value).toBe(link.text);
    fireEvent.change(note, { target: { value: 'Changed' } });
    expect(note.value).toBe('Changed');
  };
  plain(exam);
  expect(stored()).toMatchObject([{ text: 'Short' }]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => {
      throw new DOMException('Blocked.', 'SecurityError');
    },
  });
  plain(exam);
});

it('[S17] a storage that refuses to delete stops neither Add nor a link', async () => {
  const first = openPage();
  first.write('Half-written');
  await waitFor(() => expect(stored()).toHaveLength(1));
  const refuses = vi.spyOn(Object.getPrototypeOf(storage), 'removeItem').mockImplementation(() => {
    throw new DOMException('Blocked.', 'SecurityError');
  });
  first.type('Note', '');
  expect(refuses).toHaveBeenCalledTimes(1);
  expect(first.note()).toBe('');
  first.close();

  storage.setItem(Object.keys(storage)[0], 'not JSON');
  const second = openPage({ link: exam });
  await waitFor(() => expect(second.note()).toBe(exam.text));
  expect(refuses).toHaveBeenCalledTimes(2);
});
