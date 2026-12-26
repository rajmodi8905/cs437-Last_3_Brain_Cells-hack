// The patch for the INSIIT app (docs/integration/insiit) builds links that this app must be able
// to read (SPEC S17). Its link file is taken out of the patch and run as INSIIT would bundle it.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { readEntry } from '../../pilot/client/entry';
import { readSaveLink } from '../../src/app/saveLink';

const patch = readFileSync(
  new URL('../../docs/integration/insiit/anyrecall.patch', import.meta.url),
  'utf8',
);

/** `src/utils/anyrecall.ts` with INSIIT's setting filled in, and the links it opens. */
function insiit(setting: string) {
  const file = patch
    .split('\ndiff --git ')
    .find((part) => part.includes('b/src/utils/anyrecall.ts'));
  const source = file!
    .split('\n')
    .filter((line) => /^\+(?!\+\+ )/.test(line))
    .map((line) => line.slice(1))
    .join('\n')
    // Expo replaces the setting with its value when it bundles the app.
    .replace('process.env.EXPO_PUBLIC_ANYRECALL_URL', JSON.stringify(setting));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  const opened: string[] = [];
  const module = {} as {
    hasAnyRecall: boolean;
    openAnyRecall(): void;
    saveToAnyRecall(title: string, text: string): void;
  };
  new Function('exports', 'require', outputText)(module, () => ({
    openLink: (url: string) => opened.push(url),
  }));
  return { ...module, opened };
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
