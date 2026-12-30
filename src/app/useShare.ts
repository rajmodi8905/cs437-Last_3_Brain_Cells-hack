// Android's share sheet opens Add with a share's id in the address, and the service worker keeps
// the share itself for a moment (see shareTarget.ts). The app takes it from there and holds it
// until Add has filled it in or the student has refused it, also while another screen is open.
import { useCallback, useEffect, useState } from 'react';
import { takeShare, type SharedDraft } from './shareTarget';

export function useShare() {
  /** 'missing': the id came without its share, which can be used only once. */
  const [share, setShare] = useState<SharedDraft | 'missing'>();
  useEffect(() => {
    const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('share');
    if (!id) return;
    // A reload does not ask for it again.
    history.replaceState(history.state, '', '#/add');
    void takeShare(id, new URL(import.meta.env.BASE_URL, location.href).href)
      .catch(() => undefined)
      .then((draft) => setShare(draft ?? 'missing'));
  }, []);
  const done = useCallback(() => setShare(undefined), []);
  return { share, done };
}
