// "Save to AnyRecall" links from other campus apps (SPEC S17, docs/integration/save-link.md):
//   https://<site>/#/add?title=<title>&text=<text>
// Browsers send nothing after the #, so the text never reaches a server. A link only fills in
// a note; the student still saves it with "Save locally".
import { useEffect, useState } from 'react';
import { LIMITS } from '../shared';

export interface SaveLink {
  title: string;
  text: string;
  /** The text was longer than a note can hold. */
  truncated: boolean;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** The note a link asks for, or undefined when the address is not a save link. */
export function readSaveLink(hash: string): SaveLink | undefined {
  // Only the first question mark starts the values; the text may contain more.
  const start = hash.indexOf('?');
  if (start < 0 || hash.slice(0, start) !== '#/add') return undefined;
  const values = new URLSearchParams(hash.slice(start + 1));
  const read = (name: string) =>
    (values.get(name) ?? '').replace(/\r\n?/g, '\n').replace(CONTROL, '').trim();
  const title = Array.from(read('title').replace(/\s+/g, ' '));
  const text = Array.from(read('text'));
  if (!title.length && !text.length) return undefined;
  return {
    title: title.slice(0, LIMITS.maxTitleCodePoints).join(''),
    text: text.slice(0, LIMITS.maxTextCodePoints).join(''),
    truncated: text.length > LIMITS.maxTextCodePoints,
  };
}

/**
 * The save link this visit opened with, or received while open. It is kept while the student is
 * on Add or looks at the policies (the welcome dialog links to them) and dropped on any other
 * screen, which is also where saving leads. Call this before anything else that rewrites the
 * address.
 */
export function useSaveLink(screen: string) {
  const [link, setLink] = useState<SaveLink>();
  useEffect(() => {
    const read = () => {
      const found = readSaveLink(location.hash);
      if (!found) return;
      // Used once: reloading shows an empty Add screen.
      history.replaceState(history.state, '', '#/add');
      setLink(found);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  useEffect(() => {
    if (!['add', 'privacy', 'terms'].includes(screen)) setLink(undefined);
  }, [screen]);
  return link;
}
