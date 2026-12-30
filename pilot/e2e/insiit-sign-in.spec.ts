import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
// P17: opening from INSIIT offers one tap to Google sign-in. The second pilot server runs in
// Google sign-in mode (see playwright.config.ts); nothing reaches Google.
const site = 'http://127.0.0.1:4611';

/** Requests to the pilot API, and to any other site such as Google, in order. */
function apiCalls(page: Page) {
  const calls: string[] = [];
  page.on('request', (request) => {
    const { hostname, pathname, protocol } = new URL(request.url());
    if (!protocol.startsWith('http')) return;
    if (hostname !== '127.0.0.1') calls.push(request.url());
    else if (pathname.startsWith('/api/')) calls.push(pathname);
  });
  return calls;
}
async function arrive(page: Page, base = site) {
  await page.goto(`${base}/?from=insiit#/library`);
  const open = page.getByRole('button', { name: 'Open my library' });
  await open.click();
  await expect(open).toHaveCount(0);
}
const signIn = (page: Page) => page.getByRole('button', { name: 'Sign in with IITGN Google' });

test('one tap after opening from INSIIT goes to Google, and nothing is contacted before it', async ({
  page,
}) => {
  const calls = apiCalls(page);
  const google: URL[] = [];
  await page.route('**/api/v1/auth/google/start', async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    google.push(new URL(response.headers()['location']));
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'set-cookie': response.headers()['set-cookie'] },
      body: '<p>Google stand-in</p>',
    });
  });
  await arrive(page);
  await expect(signIn(page)).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(results.violations.map((v) => v.id)).toEqual([]);
    if (process.env.INSIIT_SHOTS)
      await page.screenshot({ path: `${process.env.INSIIT_SHOTS}/offer-${width}.png` });
  }
  expect(calls).toEqual([]);

  await signIn(page).click();
  await expect(page.getByText('Google stand-in')).toBeVisible();
  expect(calls).toEqual(['/api/v1/config', '/api/v1/session', '/api/v1/auth/google/start']);
  expect(google[0].host).toBe('accounts.google.com');
  expect(google[0].searchParams.get('redirect_uri')).toBe(`${site}/api/v1/auth/google/callback`);

  const state = google[0].searchParams.get('state')!;
  await page.goto(`${site}/api/v1/auth/google/callback?error=access_denied&state=${state}`);
  const sync = page.getByRole('region', { name: 'Auto-sync' });
  await expect(sync.getByRole('alert')).toHaveText('Sign-in was cancelled.');
});

test('an announcement saved from INSIIT lands in the library first, and signing in is offered after', async ({
  page,
}) => {
  const calls = apiCalls(page);
  const text = 'Meets on Tuesday at 6 pm & 7 pm.';
  await page.goto(
    `${site}/#/add?from=insiit&title=Robotics%20club&text=${encodeURIComponent(text)}`,
  );
  await page.getByRole('button', { name: 'Open my library' }).click();
  await expect(page.getByRole('textbox', { name: 'Note' })).toHaveValue(text);
  await expect(signIn(page)).toHaveCount(0);
  await expect.poll(() => page.url()).toBe(`${site}/#/add`);
  await page.getByRole('button', { name: 'Save locally' }).click();
  await expect(page.getByRole('button', { name: /^Robotics club/ })).toBeVisible();
  await expect(signIn(page)).toBeVisible();
  expect(calls).toEqual([]);
});

test('declining the INSIIT offer is remembered and contacts nothing', async ({ page }) => {
  const calls = apiCalls(page);
  await arrive(page);
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(signIn(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your library' })).toBeFocused();
  await page.goto(`${site}/?from=insiit#/library`);
  await expect(page.getByRole('heading', { name: 'Your library' })).toBeVisible();
  await expect(signIn(page)).toHaveCount(0);
  expect(calls).toEqual([]);
});

test('a visit that did not come from INSIIT gets no offer, until INSIIT opens the same tab', async ({
  page,
}) => {
  const calls = apiCalls(page);
  await page.goto(`${site}/#/library`);
  await page.getByRole('button', { name: 'Open my library' }).click();
  await expect(page.getByRole('heading', { name: 'Your library' })).toBeVisible();
  await expect(signIn(page)).toHaveCount(0);
  await page.goto(`${site}/#/library?from=insiit`);
  await expect(signIn(page)).toBeVisible();
  await expect.poll(() => page.url()).toBe(`${site}/#/library`);
  expect(calls).toEqual([]);
});

test('without a connection the tap says so in Settings, and trying again works', async ({
  page,
  context,
}) => {
  await arrive(page);
  await context.setOffline(true);
  await signIn(page).click();
  const sync = page.getByRole('region', { name: 'Auto-sync' });
  await expect(sync).toContainText('The Auto-sync service cannot be reached.');
  await expect(sync).not.toContainText('You opened AnyRecall from INSIIT');
  await context.setOffline(false);
  await sync.getByRole('button', { name: 'Try again' }).click();
  await expect(sync.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
});

test('where Google sign-in is off, the tap opens Settings, and signing in uploads nothing', async ({
  page,
  baseURL,
}) => {
  await arrive(page, baseURL);
  const calls = apiCalls(page);
  await signIn(page).click();
  const sync = page.getByRole('region', { name: 'Auto-sync' });
  const email = `insiit.${Date.now()}@iitgn.ac.in`;
  await sync.getByLabel('IITGN email').fill(email);
  await sync.getByRole('button', { name: 'Sign in (development)' }).click();
  await expect(sync).toContainText(`Signed in as ${email}`);
  expect(calls.filter((path) => /\/(items|uploads)/.test(path))).toEqual([]);
  await page.getByRole('link', { name: 'Library' }).first().click();
  await expect(signIn(page)).toHaveCount(0);
});
