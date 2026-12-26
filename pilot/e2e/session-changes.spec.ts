import { expect, test, type Page } from '@playwright/test';

// P08 and P12 in the app: a tab that stays open goes on after the student signs in again in
// another one, and an item the server refuses is named until it is accepted.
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
