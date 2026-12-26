import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
// SPEC S17 on the production build: another campus app links to Add with a title and text.

const title = 'रोबोटिक्स club – first meeting';
const text =
  'नमस्ते & welcome?\nTuesday 6 pm, lab #4 + snacks (100% free)\n<img src=x onerror="document.title=1">';
// As the INSIIT app builds it: everything after the #.
const link = (withTitle: string, withText: string) =>
  `/#/add?from=insiit&title=${encodeURIComponent(withTitle)}&text=${encodeURIComponent(withText)}`;
const note = (page: Page) => page.getByRole('textbox', { name: 'Note' });

/** The saved originals, read straight from the browser's database. */
const originals = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('anyrecall');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<{ data: Blob | ArrayBuffer }[]>((resolve, reject) => {
      const request = db.transaction('originals').objectStore('originals').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return Promise.all(rows.map((row) => new Response(row.data).text()));
  });

test('[S17] a link from another app fills in a note, sends its text nowhere and saves only when asked', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const sent: string[] = [];
  context.on('request', (request) =>
    sent.push(
      [request.url(), JSON.stringify(request.headers()), request.postData() ?? ''].join(' '),
    ),
  );

  // A first visit: the welcome dialog comes first and the text waits behind it.
  await page.goto(link(title, text));
  await page.getByRole('button', { name: 'Open my library' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(note(page)).toHaveValue(text);
  await expect(page.getByRole('textbox', { name: /^Title/ })).toHaveValue(title);
  await expect(page.getByRole('status')).toContainText('This text came from a link.');
  expect(page.url()).toMatch(/\/#\/add$/);

  // Reloading instead of saving leaves nothing behind.
  await page.reload();
  await page.getByRole('tab', { name: 'Note' }).click();
  await expect(note(page)).toHaveValue('');
  expect(await originals(page)).toEqual([]);

  await page.goto(link(title, text));
  await expect(note(page)).toHaveValue(text);
  await page.getByRole('button', { name: 'Save locally' }).click();
  await expect(page.getByRole('status')).toContainText('Saved locally');
  await expect(page.getByRole('button', { name: new RegExp(`^${title}`) })).toBeVisible();
  expect(await originals(page)).toEqual([text]);
  await expect(page).toHaveTitle(/AnyRecall/);

  expect(sent.length).toBeGreaterThan(5);
  const everything = sent.join('\n');
  for (const part of [text, title, 'snacks', 'meeting', 'नमस्ते'])
    for (const form of [part, encodeURIComponent(part)]) expect(everything).not.toContain(form);
  await context.close();
});

test('[S17] a link over a started note asks first, and the question fits a phone', async ({
  page,
}) => {
  await page.goto('/#/library');
  await page.getByRole('button', { name: 'Open my library' }).click();
  await page.goto('/#/add');
  await page.getByRole('tab', { name: 'Note' }).click();
  await note(page).fill('My own half-written note');
  await page.setViewportSize({ width: 390, height: 500 });
  await page.getByRole('button', { name: 'Save locally' }).scrollIntoViewIfNeeded();
  // The link opens where AnyRecall is already open, as it can with the installed app.
  const longTitle = 'A very long announcement title that has to wrap on a small phone screen';
  await page.goto(link(longTitle, 'Text from the link'));
  const question = page.getByRole('status').filter({ hasText: 'A link brought new text' });
  await expect(question).toContainText(longTitle);
  await expect(question.getByRole('button', { name: 'Use the new text' })).toBeInViewport();
  await expect(note(page)).toHaveValue('My own half-written note');
  expect(page.url()).not.toContain('Text');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    for (const name of ['Use the new text', 'Keep what I started'])
      expect(
        (await question.getByRole('button', { name }).boundingBox())!.height,
      ).toBeGreaterThanOrEqual(44);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(results.violations.map((v) => v.id)).toEqual([]);
    if (process.env.SAVE_LINK_SHOTS)
      await page.screenshot({ path: `${process.env.SAVE_LINK_SHOTS}/question-${width}.png` });
  }
  await question.getByRole('button', { name: 'Use the new text' }).click();
  await expect(note(page)).toHaveValue('Text from the link');
  if (process.env.SAVE_LINK_SHOTS)
    await page.screenshot({ path: `${process.env.SAVE_LINK_SHOTS}/filled-1440.png` });
});

test('[S17] on a phone, a link shows its note over an open original, and a started note survives the INSIIT tile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(link('Hostel form', 'Submit by Friday.'));
  await page.getByRole('button', { name: 'Open my library' }).click();
  await page.getByRole('button', { name: 'Save locally' }).click();
  await page.getByRole('button', { name: /^Hostel form/ }).click();
  await expect(page.locator('.preview-panel')).toBeVisible();

  await page.goto(link('Exam', 'Moved to 5 January.'));
  await expect(page.locator('.preview-panel')).toHaveCount(0);
  await expect(note(page)).toHaveValue('Moved to 5 January.');
  await note(page).fill('Moved to 5 January. Ask about the lab.');

  // INSIIT's "Open AnyRecall" tile, then back to Add; and the browser's own Back.
  await page.goto('/#/library?from=insiit');
  await expect(page.getByRole('heading', { name: 'Your library' })).toBeVisible();
  await page.goBack();
  await expect(note(page)).toHaveValue('Moved to 5 January. Ask about the lab.');
  await page.getByRole('link', { name: 'Library' }).last().click();
  await page.getByRole('link', { name: 'Add' }).last().click();
  await expect(note(page)).toHaveValue('Moved to 5 January. Ask about the lab.');
});
