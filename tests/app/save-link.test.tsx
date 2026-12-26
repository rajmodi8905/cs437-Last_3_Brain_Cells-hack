// @vitest-environment jsdom
// "Save to AnyRecall" links (SPEC S17): another app links to #/add?title=…&text=…, which fills
// in a note. The student still saves it. tests/e2e/save-link.spec.ts checks the built app.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readSaveLink } from '../../src/app/saveLink';
import type { AnyRecallServices } from '../../src/app/services';
import type { LibraryItem, SaveInput } from '../../src/shared';
import { App } from '../../src/ui/App';

afterEach(cleanup);

const link = (title: string, text: string) =>
  `#/add?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`;

function start(hash: string, seenIntro = true) {
  const save = vi.fn(async (input: SaveInput): Promise<LibraryItem> => ({
    id: 'saved',
    kind: 'note',
    title: 'Saved',
    mimeType: 'text/plain',
    byteLength: 1,
    contentSha256: 'fixture',
    originalBlobId: input.kind,
    createdAt: 1,
    status: 'queued',
    processingGeneration: 1,
  }));
  const services = {
    initialize: vi.fn(async () => {}),
    subscribeLibrary: (next: (items: LibraryItem[]) => void) => {
      next([]);
      return () => {};
    },
    preferences: {
      get: async (key: string) => (key === 'intro-seen' ? seenIntro : undefined),
      set: vi.fn(async () => {}),
    },
    library: { save, listItems: async () => [] },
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
const note = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Note' })?.value;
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
  fireEvent.submit(screen.getByRole('button', { name: 'Save locally' }).closest('form')!);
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
  fireEvent.click(await screen.findByRole('tab', { name: 'Note' }));
  const typed = { target: { value: 'My own half-written note' } };
  fireEvent.change(screen.getByRole('textbox', { name: 'Note' }), typed);

  await go(link('First link', 'First text'));
  expect(note()).toBe('My own half-written note');
  fireEvent.click(await screen.findByRole('button', { name: 'Keep what I started' }));
  expect(note()).toBe('My own half-written note');
  expect(screen.queryByRole('button', { name: 'Use the new text' })).toBeNull();

  await go(link('Second link', 'Second text'));
  fireEvent.click(await screen.findByRole('button', { name: 'Use the new text' }));
  expect(note()).toBe('Second text');
  expect(title()).toBe('Second link');
  expect(window.location.hash).toBe('#/add');
});

it('[S17] keeps the text through the welcome dialog and a look at the policies, not longer', async () => {
  start(link('Fest', 'Amalthea starts on Friday.'), false);
  fireEvent.click(await screen.findByRole('link', { name: 'Privacy Policy' }));
  await waitFor(() => expect(window.location.hash).toBe('#/privacy'));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull());
  await go('/add');
  await waitFor(() => expect(note()).toBe('Amalthea starts on Friday.'));
  await go('/library');
  await go('/add');
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  expect(note()).toBe('');
});
