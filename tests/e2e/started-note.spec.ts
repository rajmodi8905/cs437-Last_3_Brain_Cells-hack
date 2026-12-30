import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
// SPEC S17 on the production build, when the page with a started note is gone. Android closes the
// installed app's page each time a link or a share opens the app, and starts a new one (issue 84).
// Closing the page here and opening the link in another one leaves the app the same: an empty
// memory, and what the browser stored.

const link = (title: string, text: string) =>
  `/#/add?from=insiit&title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`;
const tile = '/#/library?from=insiit';
const note = (page: Page) => page.getByRole('textbox', { name: 'Note', exact: true });
const title = (page: Page) => page.getByRole('textbox', { name: /^Title/ });
const question = (page: Page) => page.getByRole('status').filter({ hasText: 'is still here' });
const earlier = (page: Page) =>
  page.getByRole('status').filter({ hasText: 'started this earlier' });
const missing = (page: Page) => page.getByRole('status').filter({ hasText: 'chosen earlier' });
/** Everything the app keeps of unsaved notes, whichever page wrote it. Files by their names. */
const stored = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.includes('unsaved'))
      .map((key) => JSON.parse(localStorage.getItem(key)!))
      .map(({ text, files }: { text: string; files: { name: string }[] }) => ({
        text,
        files: files.map(({ name }) => name),
      })),
  );

/** A new page of the same browser, as each link gets in the installed app. */
async function open(context: BrowserContext, address: string) {
  const page = await context.newPage();
  await page.goto(address);
  return page;
}
async function write(page: Page, withTitle: string, text: string) {
  await page.getByRole('tab', { name: 'Note' }).click();
  await title(page).fill(withTitle);
  await note(page).fill(text);
  // The browser has it a moment after the last key. No student closes a page faster than that.
  await expect.poll(async () => (await stored(page)).map((kept) => kept.text)).toContain(text);
}
async function choose(page: Page, ...names: string[]) {
  await page.getByRole('tab', { name: 'Files' }).click();
  await page.getByLabel('Choose files to save').setInputFiles(
    names.map((name) => ({
      name,
      mimeType: 'application/pdf',
      buffer: Buffer.from(`%PDF-1.4 ${name}`),
    })),
  );
  await expect.poll(async () => (await stored(page)).flatMap((kept) => kept.files)).toEqual(names);
}
const library = (page: Page) => page.getByRole('heading', { name: 'Your library', exact: true });
/** Saves, and waits for the library. */
async function save(page: Page) {
  await page.getByRole('button', { name: 'Save locally' }).click();
  await expect(library(page)).toBeVisible();
}
const backToAdd = (page: Page) => page.getByRole('link', { name: 'Add to library' }).click();
test.beforeEach(async ({ context }) => {
  const page = await open(context, '/#/library');
  await page.getByRole('button', { name: 'Open my library' }).click();
  // It goes once the browser has stored that it was seen, so it does not come back below.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.close();
});

const mine = 'My half-written note\nनमस्ते & ₹500 #lab 🎉';

test('[S17] a started note outlives its page: the INSIIT tile leaves it on Add, and a link asks first', async ({
  context,
}) => {
  const first = await open(context, '/#/add');
  await write(first, 'Lab report', mine);
  await first.close();

  // The tile opens the library. The started note is on Add, and says why it is there.
  const second = await open(context, tile);
  await expect(library(second)).toBeVisible();
  await backToAdd(second);
  await expect(note(second)).toHaveValue(mine);
  await expect(title(second)).toHaveValue('Lab report');
  await expect(earlier(second)).toContainText(
    'You started this earlier and have not saved it yet.',
  );
  await second.close();

  // A Save button in INSIIT asks first, and the answer counts.
  const third = await open(context, link('Exam', 'Moved to 5 January.'));
  await expect(question(third)).toContainText('A link brought new text: “Exam”.');
  await expect(note(third)).toHaveValue(mine);
  await third.getByRole('button', { name: 'Keep what I started' }).click();
  await expect(note(third)).toHaveValue(mine);
  await third.close();
  const fourth = await open(context, link('Exam', 'Moved to 5 January.'));
  await fourth.getByRole('button', { name: 'Use the new text' }).click();
  await expect(note(fourth)).toHaveValue('Moved to 5 January.');
  await expect(earlier(fourth)).toHaveCount(0);
  // The student let go of the note, and has not touched the link's text: nothing is kept.
  expect(await stored(fourth)).toEqual([]);
  await fourth.close();
  const last = await open(context, '/#/add');
  await last.getByRole('tab', { name: 'Note' }).click();
  await expect(note(last)).toHaveValue('');
});

test('[S17] each open tab keeps its own started note, and none is lost when they close', async ({
  context,
}) => {
  const first = await open(context, '/#/add');
  await write(first, '', 'In the first tab');
  // In a browser a link opens another tab, and the first one stays as it is.
  const second = await open(context, link('Fest', 'On the lawn.'));
  await expect(note(second)).toHaveValue('On the lawn.');
  await expect(question(second)).toHaveCount(0);
  await write(second, '', 'On the lawn. Bring a friend.');
  await expect(note(first)).toHaveValue('In the first tab');
  await first.close();
  await second.close();

  // The latest comes back first. Saved, it does not come back again; the other one does.
  const third = await open(context, '/#/add');
  await expect(note(third)).toHaveValue('On the lawn. Bring a friend.');
  await third.getByRole('button', { name: 'Save locally' }).click();
  await expect(third.locator('.toast')).toContainText('Saved locally');
  await third.close();
  const fourth = await open(context, '/#/add');
  await expect(note(fourth)).toHaveValue('In the first tab');
  await fourth.getByRole('button', { name: 'Discard it' }).click();
  await expect(note(fourth)).toHaveValue('');
  await expect(fourth.getByRole('heading', { name: 'Add to your library' })).toBeFocused();
  expect(await stored(fourth)).toEqual([]);
});

test('[S17] a started note survives a reload, is sent nowhere, and leaves no copy once saved', async ({
  context,
}) => {
  const sent: string[] = [];
  context.on('request', (request) =>
    sent.push([request.url(), request.postData() ?? ''].join(' ')),
  );
  const page = await open(context, '/#/add');
  await write(page, 'Lab report', mine);
  await page.reload();
  await expect(note(page)).toHaveValue(mine);
  expect(await stored(page)).toHaveLength(1);
  await save(page);
  await expect(page.getByRole('button', { name: /^Lab report/ })).toHaveCount(1);
  expect(await stored(page)).toEqual([]);
  await page.close();

  const next = await open(context, link('Exam', 'Moved to 5 January.'));
  await expect(note(next)).toHaveValue('Moved to 5 January.');
  await expect(question(next)).toHaveCount(0);
  const everything = sent.join('\n');
  for (const part of ['half-written', 'नमस्ते', 'Lab report'])
    for (const form of [part, encodeURIComponent(part)]) expect(everything).not.toContain(form);
});

test('[S17] files chosen before the page closed are named until they are here again', async ({
  context,
}) => {
  const first = await open(context, '/#/add');
  await choose(first, 'notes.pdf', 'slides.pdf');
  await first.close();
  const second = await open(context, link('Exam', 'Moved to 5 January.'));
  await expect(note(second)).toHaveValue('Moved to 5 January.');
  const both = '“notes.pdf” and 1 more were chosen earlier but not saved. Choose them again.';
  await expect(missing(second)).toContainText(both);
  await second.close();

  const third = await open(context, '/#/add');
  await expect(missing(third)).toContainText(both);
  await third.getByLabel('Choose files to save').setInputFiles({
    name: 'notes.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 notes.pdf'),
  });
  await expect(missing(third)).toContainText('“slides.pdf” was chosen earlier but not saved.');
  await third.getByRole('button', { name: 'Dismiss' }).click();
  await expect(missing(third)).toHaveCount(0);
  await save(third);
  expect(await stored(third)).toEqual([]);
});

test('[S17] a save takes only what was saved off Add, and the library says what is left', async ({
  context,
}) => {
  const first = await open(context, '/#/add');
  await write(first, 'Lab report', mine);
  await choose(first, 'scan.pdf');
  await first.close();

  // The student does what the notice says. The note stays, also for the next page.
  const page = await open(context, '/#/add');
  await expect(missing(page)).toContainText('“scan.pdf” was chosen earlier but not saved.');
  await choose(page, 'scan.pdf');
  await save(page);
  // Under its own name: the title typed for the note stays with the note.
  await expect(page.locator('.item-title')).toHaveText(['scan']);
  await expect(page.getByRole('alert')).toHaveText('The note you started on Add is not saved yet.');
  await backToAdd(page);
  await expect(note(page)).toHaveValue(mine);
  await expect(title(page)).toHaveValue('Lab report');
  await page.close();

  // A full device stops the second file. Both that are left are still chosen.
  const next = await open(context, '/#/add');
  await expect(note(next)).toHaveValue(mine);
  await choose(next, 'one.pdf', 'two.pdf', 'three.pdf');
  await next.evaluate(() => {
    let originals = 0;
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'originals' && ++originals > 1)
        throw new DOMException('Full.', 'QuotaExceededError');
      return add.apply(this, args);
    };
  });
  await save(next);
  await expect(next.getByRole('alert')).toContainText(
    'Stopped at two.pdf. 2 remaining file(s) were not saved. The note you started on Add is not saved yet.',
  );
  await backToAdd(next);
  await expect(next.locator('.selected-files .file-name')).toHaveText(['two.pdf', 'three.pdf']);
  await next.getByRole('tab', { name: 'Note' }).click();
  await expect(note(next)).toHaveValue(mine);
});

test('[S17] what a save left behind is said where the student sees it', async ({ context }) => {
  const page = await open(context, '/#/add');
  await page.setViewportSize({ width: 360, height: 400 });
  // The browser says how much room is left when the test asks it to. A second file never fits.
  await page.evaluate(() => {
    const asked: ((estimate: StorageEstimate) => void)[] = [];
    navigator.storage.estimate = () => new Promise((done) => asked.push(done));
    addEventListener('answer', (e) => {
      for (const done of asked.splice(0)) done({ quota: (e as CustomEvent).detail, usage: 0 });
    });
    let originals = 0;
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'originals' && ++originals > 1)
        throw new DOMException('Full.', 'QuotaExceededError');
      return add.apply(this, args);
    };
  });
  const go = (screen: string) =>
    page.getByLabel('Mobile navigation').getByRole('link', { name: screen }).click();
  /** Saves, and is at the end of another screen by the time the browser answers. */
  const saveAndRead = async (screen: string, room: number) => {
    await page.getByRole('button', { name: 'Save locally' }).click();
    await go(screen);
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).not.toHaveText('Add to your library');
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await expect(heading).not.toBeInViewport();
    await page.evaluate((detail) => dispatchEvent(new CustomEvent('answer', { detail })), room);
  };
  const alert = page.getByRole('alert');
  await choose(page, 'one.pdf', 'two.pdf');
  await saveAndRead('Settings', 1);
  await expect(alert).toContainText(/^What you were saving on Add is not saved yet\. These files/);
  await expect(alert).toBeInViewport();
  await go('Add');
  await saveAndRead('Library', 1e9);
  await expect(alert).toContainText('Stopped at two.pdf. 1 remaining file(s) were not saved.');
  await expect(alert).toBeInViewport();
});

test('[S17] a share to the installed app does not replace a started note without asking', async ({
  context,
}) => {
  const page = await open(context, '/#/add');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();
  await write(page, '', mine);
  // Android's share sheet sends this form, which replaces the page.
  const share = (text: string) =>
    page.evaluate((text) => {
      const form = document.createElement('form');
      Object.assign(form, { method: 'post', enctype: 'multipart/form-data' });
      form.action = './share-target';
      for (const [name, value] of Object.entries({ title: 'Mess timings', text, url: '' }))
        form.append(Object.assign(document.createElement('input'), { name, value }));
      document.body.append(form);
      form.submit();
    }, text);
  await share('Dinner is from 7:30 pm.');
  await expect(question(page)).toContainText('You shared “Mess timings”');
  await expect(note(page)).toHaveValue(mine);
  await page.getByRole('button', { name: 'Keep what I started' }).click();
  await expect(question(page)).toHaveCount(0);
  await share('Dinner is from 7:30 pm.');
  await page.getByRole('button', { name: 'Use what I shared' }).click();
  await expect(note(page)).toHaveValue('Dinner is from 7:30 pm.');
  await expect(title(page)).toHaveValue('Mess timings');
});

test('[S17] a double click on “Keep what I started” lets nothing go', async ({ context }) => {
  const first = await open(context, '/#/add');
  await write(first, '', mine);
  await choose(first, 'scan.pdf');
  await first.close();
  const page = await open(context, link('Exam', 'Moved to 5 January.'));
  await page.setViewportSize({ width: 1440, height: 900 });
  const keep = (await page.getByRole('button', { name: 'Keep what I started' }).boundingBox())!;
  const [x, y] = [keep.x + keep.width - 20, keep.y + keep.height / 2];
  await page.mouse.dblclick(x, y);
  await expect(question(page)).toHaveCount(0);
  // The first click moved this button to where the second one went.
  expect(
    await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.textContent, [x, y]),
  ).toBe('Dismiss');
  await expect(missing(page)).toContainText('“scan.pdf” was chosen earlier but not saved.');
  expect(await stored(page)).toMatchObject([{ text: mine, files: ['scan.pdf'] }]);
});

test('[S17] what Add says about an earlier note fits a phone and half a screen, and can be reached', async ({
  context,
}) => {
  const first = await open(context, '/#/add');
  await write(first, '', mine);
  await choose(first, 'Lab manual, second semester, corrected version.pdf');
  await first.getByRole('tab', { name: 'Note' }).click();
  await first.close();
  const buttons = { question: ['Use the new text', 'Keep what I started', 'Dismiss'] };
  const reminders = { earlier: ['Discard it', 'Dismiss'] };
  for (const [address, shown] of [
    [link('Exam', 'Moved to 5 January.'), buttons],
    ['/#/add', reminders],
  ] as const) {
    const page = await open(context, address);
    const [[shot, names]] = Object.entries(shown);
    for (const width of [1440, 680, 360]) {
      await page.setViewportSize({ width, height: 800 });
      for (const name of names) {
        const button = page.getByRole('button', { name });
        await expect(button).toBeInViewport();
        expect((await button.boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
      }
      await check(page, `${shot}-${width}`);
    }
    await page.close();
  }
});

/** Nothing is cut off at the side, and nothing gets in the way of assistive technology. */
async function check(page: Page, shot: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const text of await page.locator('.notice > span:not(.button-row)').all())
    expect((await text.boundingBox())!.width).toBeGreaterThan(200);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);
  if (process.env.SAVE_LINK_SHOTS)
    await page.screenshot({ path: `${process.env.SAVE_LINK_SHOTS}/${shot}.png` });
}
