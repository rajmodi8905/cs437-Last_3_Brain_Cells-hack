import { useState } from 'react';
import type { AnyRecallServices } from '../../src/app/services';
import { getAutoSync } from '../client/autosync';

/** For a student who opened AnyRecall from INSIIT and is not signed in: one tap to Google. */
export function SignInOffer({ services }: { services: AnyRecallServices }) {
  const controller = getAutoSync(services);
  const [busy, setBusy] = useState(false);
  const signIn = async () => {
    setBusy(true);
    // Settings shows why when this did not lead to Google.
    if (!(await controller.acceptSignInOffer())) location.hash = '#/settings';
    setBusy(false);
  };
  return (
    <div className="notice install-offer">
      <span>
        You opened AnyRecall from INSIIT. Sign in to use your library on your other devices too.
        Nothing uploads unless you include your library.
      </span>
      <span className="button-row">
        <button className="button secondary" disabled={busy} onClick={() => void signIn()}>
          Sign in with IITGN Google
        </button>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => void controller.declineSignInOffer()}
        >
          Not now
        </button>
      </span>
    </div>
  );
}
