// @vitest-environment jsdom
// What is on Add and not saved stays while another screen is open (SPEC S17), so a link from
// another app cannot lose it. These cases check that nothing comes back that should not.
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddDraft } from '../../src/app/addDraft';
import type { CaptureService } from '../../src/app/services';
import type { SaveLink } from '../../src/app/saveLink';
import type { LibraryItem, SaveInput } from '../../src/shared';
import { Add } from '../../src/ui/Add';

afterEach(cleanup);

const pdf = (name: string) => new File([`%PDF-1.4 ${name}`], name, { type: 'application/pdf' });
const page = { url: 'https://example.test/a', title: 'Page A', text: 'Text of page A' };
/** Opens Add with what an earlier visit left in `draft`. */
function open(
  draft: React.RefObject<AddDraft | undefined>,
  save: (input: SaveInput) => Promise<LibraryItem> = async () => ({ id: 'saved' }) as LibraryItem,
  link?: SaveLink,
) {
  const onSaved = vi.fn();
  const capture = {
    captureWebpage: async () => ({ ...page, truncated: false }),
    validateWebUrl: (url: string) => new URL(url),
  } as unknown as CaptureService;
  const view = render(
    <Add repository={{ save }} capture={capture} draft={draft} link={link} onSaved={onSaved} />,
  );
  return { ...view, onSaved };
}
const newDraft = () => createRef<AddDraft | undefined>() as React.RefObject<AddDraft | undefined>;
const choose = (...files: File[]) =>
  fireEvent.change(screen.getByLabelText('Choose files to save'), { target: { files } });
const listed = () =>
  screen.queryAllByRole('button', { name: /^Remove .+\./ }).map((b) => b.ariaLabel);
const submit = () =>
  fireEvent.submit(screen.getByRole('button', { name: 'Save locally' }).closest('form')!);
const pageText = () =>
  screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Saved page text' });

it('[S17] leaves only the unsaved files selected when a batch stops halfway', async () => {
  const draft = newDraft();
  const save = vi
    .fn(async (_input: SaveInput) => ({ id: 'saved' }) as LibraryItem)
    .mockResolvedValueOnce({ id: 'one' } as LibraryItem)
    .mockRejectedValueOnce(new Error('The disk is full.'));
  const { onSaved, unmount } = open(draft, save);
  choose(pdf('one.pdf'), pdf('two.pdf'), pdf('three.pdf'));
  submit();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][1]).toContain('Stopped at two.pdf.');
  await waitFor(() => expect(listed()).toEqual(['Remove two.pdf', 'Remove three.pdf']));
  unmount();
  open(draft);
  expect(listed()).toEqual(['Remove two.pdf', 'Remove three.pdf']);
});

it('[S17] does not offer files again that are still being saved', async () => {
  const draft = newDraft();
  let finish = () => {};
  const { unmount } = open(
    draft,
    () => new Promise((resolve) => (finish = () => resolve({ id: 'one' } as LibraryItem))),
  );
  choose(pdf('one.pdf'));
  submit();
  await screen.findByRole('button', { name: 'Saving…' });
  unmount();
  await act(async () => finish());
  open(draft);
  expect(listed()).toEqual([]);
});

it('[S17] keeps captured text tied to its page, and a note away from it', async () => {
  const draft = newDraft();
  const first = open(draft);
  fireEvent.click(screen.getByRole('tab', { name: 'Webpage' }));
  const address = (url: string) =>
    fireEvent.change(screen.getByRole('textbox', { name: /Public webpage/ }), {
      target: { value: url },
    });
  const capture = async () => {
    address(page.url);
    fireEvent.click(screen.getByRole('button', { name: 'Capture' }));
    await waitFor(() => expect(pageText().value).toBe(page.text));
  };
  await capture();
  first.unmount();

  // Another address after coming back: the first page's text must not be saved under it.
  const second = open(draft);
  expect(pageText().value).toBe(page.text);
  address('https://example.test/b');
  expect(pageText().value).toBe('');
  // What the student has changed is their own, so another address leaves it.
  await capture();
  fireEvent.change(pageText(), { target: { value: `${page.text} My remarks` } });
  address('https://example.test/b');
  expect(pageText().value).toBe(`${page.text} My remarks`);
  await capture();
  second.unmount();

  // Text from a link is a note. It leaves the captured page alone, no address changes it, and
  // capturing a page does not either.
  open(draft, undefined, { title: 'Exam', text: 'Moved to 5 January.', truncated: false });
  fireEvent.click(screen.getByRole('button', { name: 'Use the new text' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Webpage' }));
  expect(pageText().value).toBe(page.text);
  address('https://example.test/c');
  expect(pageText().value).toBe('');
  await capture();
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' }).value).toBe(
    'Moved to 5 January.',
  );
});

it('[S17] tells a screen what changes until that screen is closed', () => {
  const draft = new AddDraft();
  const told = vi.fn();
  const close = draft.subscribe(told);
  draft.write({ text: 'A note' });
  close();
  draft.write({ text: 'A longer note' });
  expect(told).toHaveBeenCalledTimes(1);
});
