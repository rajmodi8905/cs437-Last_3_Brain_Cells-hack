// The patch for the INSIIT app (docs/integration/insiit) builds links that this app must be able
// to read (SPEC S17). Its code is taken out of the patch and run as INSIIT would bundle it, with
// stand-ins for what INSIIT provides.
import { readFileSync } from 'node:fs';
import React from 'react';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { readEntry } from '../../pilot/client/entry';
import { readSaveLink } from '../../src/app/saveLink';

const patch = readFileSync(
  new URL('../../docs/integration/insiit/anyrecall.patch', import.meta.url),
  'utf8',
);

/** The lines the patch adds to a file of INSIIT's. */
const added = (file: string) =>
  patch
    .split('\ndiff --git ')
    .find((part) => part.includes(`b/${file}\n`))!
    .split('\n')
    .filter((line) => /^\+(?!\+\+ )/.test(line))
    .map((line) => line.slice(1))
    .join('\n');

/** The exports of a module, given what its imports provide. */
function load<T>(source: string, imports: Record<string, unknown> = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
  });
  const module = {} as T;
  new Function('exports', 'require', 'React', outputText)(
    module,
    (name: string) => imports[name],
    React,
  );
  return module;
}

/** `src/utils/anyrecall.ts` with INSIIT's setting filled in, and the links it opens. */
function insiit(setting: string) {
  const opened: string[] = [];
  const app = load<{
    hasAnyRecall: boolean;
    openAnyRecall(): void;
    saveToAnyRecall(title: string, text: string): void;
  }>(
    // Expo replaces the setting with its value when it bundles the app.
    added('src/utils/anyrecall.ts').replace(
      'process.env.EXPO_PUBLIC_ANYRECALL_URL',
      JSON.stringify(setting),
    ),
    { './linking': { openLink: (url: string) => opened.push(url) } },
  );
  return { ...app, opened };
}

it('[S17] reads every link the INSIIT patch opens, and the patch shows nothing without a site', () => {
  const app = insiit(' https://recall.test/ ');
  expect(app.hasAnyRecall).toBe(true);
  const title = 'Robotics & AI club: what’s next? #4';
  const text = 'मंगलवार 6 pm + snacks (100% free)\nhttps://example.test/form?a=1&b=2#top 😀';
  app.saveToAnyRecall(title, text);
  app.openAnyRecall();
  const [save, library] = app.opened;

  expect(readSaveLink(new URL(save).hash)).toEqual({ title, text, truncated: false });
  expect(readEntry(library)).toMatchObject({
    from: 'insiit',
    cleanUrl: 'https://recall.test/#/library',
  });
  for (const link of app.opened) {
    expect(readEntry(link).from).toBe('insiit');
    // Nothing before the #: a server never sees it, and an open AnyRecall is not reloaded.
    expect(link.split('#')[0]).toBe('https://recall.test/');
  }

  for (const blank of ['', '  ']) expect(insiit(blank).hasAnyRecall).toBe(false);
});

it('[S17] shows the tile and Save buttons of the INSIIT patch only with a site', () => {
  const tile = /\.\.\.\(hasAnyRecall[\s\S]*?: \[\]\)/.exec(
    added('src/features/home/components/ServicesGrid.tsx'),
  )![0];
  for (const setting of ['https://recall.test', '']) {
    const app = insiit(setting);
    const { tiles } = load<{ tiles: { onPress(): void }[] }>(
      `import { hasAnyRecall, openAnyRecall } from '@/utils/anyrecall';
       const LibraryBig = 'svg';
       export const tiles = [${tile}];`,
      { '@/utils/anyrecall': app },
    );
    const { default: Button } = load<{
      default(props: { title: string; text: string }): React.ReactElement<{
        onPress(): void;
      }> | null;
    }>(added('src/shared/components/SaveToAnyRecall.tsx'), {
      react: { default: React },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles } },
      'lucide-react-native': {},
      '@core/theme': { useTheme: () => ({ colors: {}, spacing: {} }) },
      '@/utils/anyrecall': app,
    });
    const button = Button({ title: 'Fest', text: 'Friday' });
    if (!setting) {
      expect(tiles).toEqual([]);
      expect(button).toBeNull();
      continue;
    }
    tiles[0].onPress();
    button!.props.onPress();
    expect(app.opened).toEqual([
      'https://recall.test/#/library?from=insiit',
      'https://recall.test/#/add?from=insiit&title=Fest&text=Friday',
    ]);
  }
});

it.each([
  [
    'an announcement',
    'src/features/announcements/screens/AnnouncementsScreen.tsx',
    'announcement',
    { title: 'Fest', description: 'Starts on Friday.', added_on_timestamp: 1 },
    'Starts on Friday.\n\nINSIIT announcement, date 1',
  ],
  [
    'an event',
    'src/features/events/components/EventDetailModal.tsx',
    'event',
    { title: 'Fest', venue: 'Lawn', startDateTime: 2, time: '6 pm', description: 'Free entry.' },
    'Where: Lawn\nWhen: date 2, 6 pm\n\nFree entry.\n\nINSIIT event',
  ],
])('[S17] passes on only what INSIIT shows of %s', (_, file, name, shown, text) => {
  const button = /<SaveToAnyRecall[\s\S]*?\/>/.exec(added(file))![0];
  // Any other field, such as the email address of whoever posted it, fails the test.
  const item = new Proxy(shown, {
    get: (fields: Record<string, unknown>, field) => {
      if (field in fields) return fields[String(field)];
      throw new Error(`The patch reads ${name}.${String(field)}.`);
    },
  });
  const { render } = load<{
    render(...given: unknown[]): React.ReactElement<{ title: string; text: string }>;
  }>(`export const render = (${name}, formatBackendDate, SaveToAnyRecall) => (${button});`);
  const { props } = render(item, (date: number) => `date ${date}`, 'button');
  expect(props).toEqual({ title: 'Fest', text });
});

it('[S17] leaves out the place of an INSIIT event that has none', () => {
  const file = 'src/features/events/components/EventDetailModal.tsx';
  const button = /<SaveToAnyRecall[\s\S]*?\/>/.exec(added(file))![0];
  const { render } = load<{
    render(...given: unknown[]): React.ReactElement<{ text: string }>;
  }>(`export const render = (event, formatBackendDate, SaveToAnyRecall) => (${button});`);
  // INSIIT turns a missing address into an empty text.
  const event = { title: 'Fest', venue: '', startDateTime: 2, time: '6 pm', description: '' };
  const { props } = render(event, (date: number) => `date ${date}`, 'button');
  expect(props.text).toBe('When: date 2, 6 pm\n\nINSIIT event');
});
