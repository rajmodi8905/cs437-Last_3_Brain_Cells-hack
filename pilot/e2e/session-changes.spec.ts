import { expect, test, type Page } from '@playwright/test';

// P08, P10 and P12 in the app: tabs that stay open follow what the student does in another one,
// and an item the server refuses is named until it is accepted.
let account = 0;
const freshEmail = () => `session.${Date.now()}.${account++}@iitgn.ac.in`;
const pdf = (text: string) => Buffer.from('%PDF-1.4\n' + `${text} `.repeat(300) + '\n%%EOF');

async function openApp(page: Page) {
  await page.goto('/#/library');
  await page.getByRole('button', { name: 'Open my library' }).click();
}
async function savePdf(page: Page, title: string) {
  await page.goto('/#/add');
  await page
    .getByLabel('Choose files to save')
    .setInputFiles({ name: `${title}.pdf`, mimeType: 'application/pdf', buffer: pdf(title) });
  await page.getByLabel(/^Title/).fill(title);
  await page.getByRole('button', { name: 'Save locally' }).click();
  await expect(page.locator('.toast')).toContainText('Saved locally');
}
async function openSync(page: Page) {
  await page.goto('/#/settings');
  return page.getByRole('region', { name: 'Auto-sync' });
}
async function signIn(page: Page, email: string) {
  const sync = await openSync(page);
  await sync.getByLabel('IITGN email').fill(email);
  await sync.getByRole('button', { name: 'Sign in (development)' }).click();
  await expect(sync).toContainText(`Signed in as ${email}`);
  return sync;
}
async function start(page: Page, email: string) {
  await openApp(page);
  const sync = await openSync(page);
  await sync.getByRole('button', { name: 'Set up Auto-sync' }).click();
  await signIn(page, email);
  await sync.getByRole('button', { name: "Include this device's library" }).click();
  await expect(sync).toContainText('0 items synced');
  return sync;
}

test('an item the server refuses is named until Sync now gets it through', async ({ page }) => {
  const sync = await start(page, freshEmail());
  await page.route('**/api/v1/items/*/upload', (route) =>
    route.fulfill({
      status: 400,
      json: { error: { code: 'INVALID_INPUT', message: 'This item is not valid.' } },
    }),
  );
  await savePdf(page, 'Mess timings');
  await openSync(page);
  const notice = sync.getByText(/did not accept “Mess timings”/);
  await expect(notice).toContainText('It is still on this device. Choose Sync now to try again.');
  await expect(sync).toContainText('0 items synced');
  await expect(sync).not.toContainText('Retrying');

  await page.unrouteAll();
  await sync.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.locator('.toast')).toContainText('1 change synced');
  await expect(sync).toContainText('1 item synced');
  await expect(notice).toHaveCount(0);
});

test('a tab that stays open goes on after signing in again in another tab', async ({
  page,
  context,
}) => {
  const email = freshEmail();
  const sync = await start(page, email);
  // Meanwhile this tab reaches nothing, so it cannot notice that the first sign-in ended.
  await page.route('**/api/v1/**', (route) => route.abort());
  const other = await context.newPage();
  const otherSync = await openSync(other);
  await otherSync.getByRole('button', { name: 'Sign out', exact: true }).click();
  await otherSync.getByRole('button', { name: 'Set up Auto-sync' }).click();
  await signIn(other, email);
  await other.close();
  await page.unrouteAll();

  await savePdf(page, 'Lab sheet');
  await openSync(page);
  await expect(sync).toContainText('1 item synced', { timeout: 40_000 });
  await expect(sync).not.toContainText('did not accept');
});

test('two open tabs share one library and follow each other', async ({ context }) => {
  await context.clock.install();
  const email = freshEmail();
  const one = await context.newPage();
  const first = await start(one, email);
  const two = await context.newPage();
  const second = await openSync(two);
  // Each tab looks every 15 seconds at what the others did, and one that finds another one
  // syncing shows the result a look later.
  const bothShow = (text: string) =>
    expect(async () => {
      await context.clock.fastForward(16_000);
      for (const sync of [first, second])
        await expect(sync).toContainText(text, { timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
  await bothShow('Auto-sync is on. 0 items synced.');

  // Both tabs would send it. The browser lets one of them.
  const uploads: string[] = [];
  context.on('request', (request) => {
    if (request.url().endsWith('/upload')) uploads.push(request.postData() ?? '');
  });
  await savePdf(one, 'Hostel rules');
  await openSync(one);
  await bothShow('1 item synced');
  expect(uploads).toHaveLength(1);

  await second.getByRole('button', { name: 'Pause sync on this device' }).click();
  await bothShow('Sync is paused on this device.');
  await first.getByRole('button', { name: 'Resume sync' }).click();
  await bothShow('Auto-sync is on. 1 item synced.');

  await first.getByRole('button', { name: 'Turn on end-to-end encryption' }).click();
  const code = (await first.locator('.recovery-code').innerText()).trim();
  await first.getByLabel('Type the last group of the code').fill(code.split('-').at(-1)!);
  await first.getByRole('button', { name: 'Turn on encryption' }).click();
  await bothShow('On. Originals, titles and search data are encrypted');

  // The library that follows a removed one is readable, and both tabs say so.
  await second.getByRole('button', { name: 'Remove cloud library' }).click();
  await second.getByRole('button', { name: 'Yes, remove cloud library' }).click();
  await bothShow("Include this device's library");
  await first.getByRole('button', { name: "Include this device's library" }).click();
  await bothShow('Auto-sync is on. 1 item synced.');
  await bothShow('Off. Cloud copies are encrypted in storage only if');
  expect(uploads.at(-1)).toContain('Hostel rules');

  await first.getByRole('button', { name: 'Sign out', exact: true }).click();
  await bothShow('Set up Auto-sync');
  for (const sync of [first, second]) await expect(sync).not.toContainText(email);
});
