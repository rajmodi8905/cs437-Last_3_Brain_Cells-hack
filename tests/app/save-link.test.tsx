// @vitest-environment jsdom
// "Save to AnyRecall" links (SPEC S17): another app links to #/add?title=…&text=…, which fills
// in a note. The student still saves it. tests/e2e/save-link.spec.ts checks the built app.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readSaveLink } from '../../src/app/saveLink';
import type { AnyRecallServices } from '../../src/app/services';
import { storeShare } from '../../src/app/shareTarget';
import type { LibraryItem, SaveInput } from '../../src/shared';
import { App } from '../../src/ui/App';

// jsdom has no scrolling; the app scrolls to the top of the form after a link takes its turn.
beforeEach(() => void vi.spyOn(window, 'scrollTo').mockImplementation(() => {}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const link = (title: string, text: string) =>
  `#/add?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`;

const saved = (id: string): LibraryItem => ({
  id,
  kind: 'note',
  title: 'Saved',
  mimeType: 'text/plain',
  byteLength: 1,
  contentSha256: 'fixture',
  originalBlobId: 'original',
  createdAt: 1,
  status: 'queued',
  processingGeneration: 1,
});
function start(hash: string, { seenIntro = true, items = [] as LibraryItem[] } = {}) {
  const save = vi.fn(async (_input: SaveInput): Promise<LibraryItem> => saved('saved'));
  const services = {
    initialize: vi.fn(async () => {}),
    subscribeLibrary: (next: (items: LibraryItem[]) => void) => {
      next(items);
      return () => {};
    },
    preferences: {
      get: async (key: string) => (key === 'intro-seen' ? seenIntro : undefined),
      set: vi.fn(async () => {}),
    },
    library: {
      save,
      listItems: async () => items,
      readOriginal: async () => new Blob(['kept']),
      getOriginal: async () => new Blob(['kept']),
    },
    engine: {
      ready: true,
      downloadBytes: 1000,
      indexItem: vi.fn(async () => {}),
      subscribeProgress: () => () => {},
      dispose: vi.fn(async () => {}),
    },
    capture: {},
  } as unknown as AnyRecallServices;
  window.location.hash = hash;
  render(<App services={services} />);
  return save;
}
const go = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
/** The app changed the address itself; jsdom reports that a moment later. */
const follow = () => act(async () => void window.dispatchEvent(new HashChangeEvent('hashchange')));
const note = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Note' })?.value;
/** Starts a note of the student's own. */
async function write(text: string) {
  fireEvent.click(await screen.findByRole('tab', { name: 'Note' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), { target: { value: text } });
}
const saveLocally = () =>
  fireEvent.submit(screen.getByRole('button', { name: 'Save locally' }).closest('form')!);
const heading = () => screen.getByRole('heading', { name: 'Add to your library' });
/** Presses a button as a keyboard does: it has focus first. */
async function press(name: string) {
  const button = await screen.findByRole('button', { name });
  button.focus();
  fireEvent.click(button);
}
const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: /^Title/ }).value;

it('[S17] reads a title and text exactly, and only from a save link', () => {
  const text = 'Mess ₹60 & खाना?\nकल 7:30 #dinner + 50% <img src=x onerror=alert(1)>';
  expect(readSaveLink(link('Mess – कल', text))).toEqual({
    title: 'Mess – कल',
    text,
    truncated: false,
  });
  // A link typed by hand may leave a question mark as it is and use + for spaces.
  expect(readSaveLink('#/add?text=Where+is+it?&title=Lost')).toEqual({
    title: 'Lost',
    text: 'Where is it?',
    truncated: false,
  });
  for (const other of ['', '#/add', '#/add?share=1', '#/add?title=%20&text=', '#/library?text=x'])
    expect(readSaveLink(other), other).toBeUndefined();
});

it('[S17] cuts a link to what a note can hold and drops control characters', () => {
  const read = readSaveLink(link('😀'.repeat(200), '😀'.repeat(20_500)))!;
  expect(Array.from(read.title)).toHaveLength(120);
  expect(Array.from(read.text)).toHaveLength(20_000);
  expect(read.truncated).toBe(true);
  expect(readSaveLink(link(' Two\nlines\u0000 ', '\u0000a\r\nb\u0007\tc '))).toEqual({
    title: 'Two lines',
    text: 'a\nb\tc',
    truncated: false,
  });
});

it('[S17] fills in a note, leaves the address clean and saves only when asked', async () => {
  // `from` is left for the entry reader, which removes it after noting where the visit came from.
  const save = start(link('Robotics club', 'Meets on Tuesday at 6 pm.').replace('?', '?from=x&'));
  await waitFor(() => expect(note()).toBe('Meets on Tuesday at 6 pm.'));
  expect(title()).toBe('Robotics club');
  expect(window.location.hash).toBe('#/add');
  expect(screen.getByText(/came from a link/)).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  saveLocally();
  await waitFor(() =>
    expect(save).toHaveBeenCalledExactlyOnceWith({
      kind: 'note',
      title: 'Robotics club',
      text: 'Meets on Tuesday at 6 pm.',
    }),
  );
  // Saved once: opening Add again starts empty.
  await go('/add');
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  expect(note()).toBe('');
});

it('[S17] says when a long text was cut', async () => {
  start(link('Long', 'x'.repeat(20_001)));
  await waitFor(() => expect(note()).toHaveLength(20_000));
  expect(screen.getByText(/first 20,000 characters/)).toBeTruthy();
});

it('[S17] asks before replacing what the student started', async () => {
  start('/add');
  await write('My own half-written note');

  await go(link('First link', 'First text'));
  expect(note()).toBe('My own half-written note');
  await press('Keep what I started');
  expect(note()).toBe('My own half-written note');
  expect(screen.queryByRole('button', { name: 'Use the new text' })).toBeNull();
  // The pressed button is gone; the keyboard goes on from the heading.
  expect(document.activeElement).toBe(heading());

  await go(link('Second link', 'Second text'));
  await press('Use the new text');
  expect(note()).toBe('Second text');
  expect(title()).toBe('Second link');
  expect(window.location.hash).toBe('#/add');
  expect(document.activeElement).toBe(heading());

  // One message about links at a time: the notice waits until the question is answered.
  expect(screen.getByText(/came from a link/)).toBeTruthy();
  await go(link('Third link', 'Third text'));
  expect(screen.queryByText(/came from a link/)).toBeNull();
  await press('Keep what I started');
  expect(note()).toBe('Second text');
  expect(screen.getByText(/came from a link/)).toBeTruthy();
});

it('[S17] keeps the files a student chose when a link opens', async () => {
  start('/add');
  const file = new File(['%PDF-1.4'], 'lab-manual.pdf', { type: 'application/pdf' });
  fireEvent.change(await screen.findByLabelText('Choose files to save'), {
    target: { files: [file] },
  });
  await go(link('Fest', 'Amalthea starts on Friday.'));
  expect(await screen.findByRole('button', { name: 'Use the new text' })).toBeTruthy();
  expect(screen.getByText('lab-manual.pdf')).toBeTruthy();
  await press('Keep what I started');
  expect(screen.getByText('lab-manual.pdf')).toBeTruthy();
});

it.each(['before', 'during'])(
  '[S17] fills in the link next when it came %s the save of something else',
  async (when) => {
    const save = start('/add');
    let finish = () => {};
    save.mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve(saved('mine')))),
    );
    await write('My own note');
    if (when === 'before') await go(link('Exam', 'Moved to 5 January.'));
    saveLocally();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    if (when === 'during') await go(link('Exam', 'Moved to 5 January.'));
    await act(async () => finish());
    await follow();
    expect(save.mock.calls).toEqual([[{ kind: 'note', title: '', text: 'My own note' }]]);
    // The student goes on with the link's text here; it is not saved for them.
    expect(window.location.hash).toBe('#/add');
    expect(note()).toBe('Moved to 5 January.');
    expect(title()).toBe('Exam');
    expect(screen.queryByRole('button', { name: 'Use the new text' })).toBeNull();
    expect(
      screen.getByText(/^What you started is saved\. This text came from a link/),
    ).toBeTruthy();
    expect(document.activeElement).toBe(heading());
    // The second click of a double click on Save locally does nothing.
    const button = screen.getByRole('button', { name: 'Save locally' });
    expect(fireEvent.click(button, { detail: 2 })).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
  },
);

it('[S17] keeps what was started, and a waiting link, while another screen is open', async () => {
  const save = start('/add');
  await write('My half-written note');
  // INSIIT's "Open AnyRecall" tile, while the note is being written.
  await go('/library?from=insiit');
  await waitFor(() => expect(note()).toBeUndefined());
  await go('/add');
  expect(note()).toBe('My half-written note');

  await go(link('Exam', 'Moved to 5 January.'));
  await go('/settings');
  await go('/add');
  expect(note()).toBe('My half-written note');
  await press('Use the new text');
  await go('/settings');
  await go('/add');
  expect(note()).toBe('Moved to 5 January.');
  expect(screen.getByText(/came from a link/)).toBeTruthy();

  // Kept until it is saved, and only until then.
  saveLocally();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await follow();
  expect(window.location.hash).toBe('#/library');
  await go('/add');
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  expect(note()).toBe('');
  expect(screen.queryByText(/came from a link/)).toBeNull();
});

it('[S17] shows the filled-in note when a saved original was open', async () => {
  start('/library', { items: [{ ...saved('one'), title: 'Hostel form', status: 'ready' }] });
  fireEvent.click(await screen.findByRole('button', { name: /^Hostel form/ }));
  await waitFor(() => expect(document.querySelector('.preview-panel')).toBeTruthy());
  await go(link('Exam', 'Moved to 5 January.'));
  await waitFor(() => expect(document.querySelector('.preview-panel')).toBeNull());
  expect(note()).toBe('Moved to 5 January.');
});

it('[S17] keeps the text through the welcome dialog and a look at the policies', async () => {
  start(link('Fest', 'Amalthea starts on Friday.'), { seenIntro: false });
  fireEvent.click(await screen.findByRole('link', { name: 'Privacy Policy' }));
  await waitFor(() => expect(window.location.hash).toBe('#/privacy'));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull());
  fireEvent.click(await screen.findByRole('link', { name: 'Back to Add' }));
  await waitFor(() => expect(note()).toBe('Amalthea starts on Friday.'));

  // Opened from Settings, a policy leads back there.
  await go('/settings');
  await go('/terms');
  expect(await screen.findByRole('link', { name: 'Back to Settings' })).toBeTruthy();
});

it('[S17] the library says what a save left behind, and it is still on Add', async () => {
  const save = start('/add');
  save.mockResolvedValueOnce(saved('one')).mockRejectedValueOnce(new Error('The disk is full.'));
  const choose = async (type: string, ...names: string[]) => {
    const files = names.map((name) => new File([name], name, { type }));
    fireEvent.change(await screen.findByLabelText('Choose files to save'), { target: { files } });
  };
  await write('My own note');
  fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
  await choose('application/pdf', 'one.pdf', 'two.pdf', 'three.pdf');
  const listed = () =>
    screen.queryAllByRole('button', { name: /^Remove .+\./ }).map((b) => b.ariaLabel);
  saveLocally();
  await waitFor(() => expect(window.location.hash).toBe('#/library'));
  await follow();
  expect(screen.getByRole('alert').textContent).toContain(
    'Stopped at two.pdf. 2 remaining file(s) were not saved. The note you started on Add is not saved yet.',
  );
  await go('/add');
  expect(listed()).toEqual(['Remove two.pdf', 'Remove three.pdf']);

  // The note beside them is saved alone.
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  saveLocally();
  await waitFor(() => expect(window.location.hash).toBe('#/library'));
  await follow();
  expect(screen.getByRole('alert').textContent).toBe(
    'The files you chose on Add are not saved yet.',
  );
  await go('/add');
  expect(listed()).toEqual(['Remove two.pdf', 'Remove three.pdf']);

  // Long as it is, and whatever the files are called, the student can read which ones are missing.
  await choose('text/plain', 'Hash tables.txt', 'JSON.txt', 'notes.txt');
  saveLocally();
  await waitFor(() => expect(window.location.hash).toBe('#/library'));
  await follow();
  const why = 'is a TXT file. Choose a JPEG, PNG, WebP, PDF, MP3, WAV, M4A or MP4 file.';
  expect(screen.getByRole('alert').textContent).toBe(
    `“Hash tables.txt” ${why} “JSON.txt” ${why} “notes.txt” ${why} 3 remaining file(s) were not saved.`,
  );

  // Whichever screen is open when a save fails, the student hears of it.
  await go('/add');
  await write('Another note');
  let fail = () => {};
  save.mockImplementationOnce(
    () => new Promise((_, reject) => (fail = () => reject(new Error('The disk is full.')))),
  );
  saveLocally();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(6));
  await go('/settings');
  await act(async () => fail());
  expect(window.location.hash).toBe('#/settings');
  expect(screen.getByRole('alert').textContent).toBe(
    'What you were saving on Add is not saved yet. The disk is full.',
  );
});

it('[S17] holds a share from another app until it is used, and offers it once', async () => {
  const cache = new Map<string, Response>();
  const put = async (key: string, value: Response) => void cache.set(key, value);
  const open = async () => ({ put, match: async (key: string) => cache.get(key) });
  vi.stubGlobal('caches', { open, delete: async () => cache.clear() });
  try {
    const form = new FormData();
    form.set('text', 'Dinner is from 7:30 pm.');
    const id = await storeShare(form, new URL('/', location.href).href);
    const save = start(`/add?share=${id}`);
    await waitFor(() => expect(note()).toBe('Dinner is from 7:30 pm.'));
    expect(window.location.hash).toBe('#/add');
    saveLocally();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await follow();
    await go('/add');
    fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
    expect(note()).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});
