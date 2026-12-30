import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AnyRecallServices } from '../../src/app/services';
import { downloadBlob } from '../../src/app/download';
import { plainMessage } from '../../src/app/plainError';
import { enterViewer } from '../../src/app/viewerHistory';
import { bytes } from '../../src/ui/hooks';
import { getAutoSync, syncSummary } from '../client/autosync';
import { EncryptionPanel, IncludeLibrary } from './EncryptionPanel';
import { HostingNotice } from './HostingNotice';

const kindNames: Record<string, string> = {
  image: 'Image',
  pdf: 'PDF',
  note: 'Note',
  webpage: 'Webpage',
  audio: 'Audio',
  video: 'Video',
};

/** Pilot Auto-sync settings. Local only stays the default until the user signs in and opts in. */
export function AutoSyncSection({
  services,
  notify = () => undefined,
}: {
  services: AnyRecallServices;
  /** Confirms a finished action with the app's notification. */
  notify?: (message: string) => void;
}) {
  // App-wide controller: leaving Settings does not stop syncing.
  const controller = getAutoSync(services);
  const view = useSyncExternalStore(controller.subscribe, controller.getView);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [exportStatus, setExportStatus] = useState('');
  const [confirming, setConfirming] = useState<string>();
  const [removeLocalCopies, setRemoveLocalCopies] = useState(false);
  const [account, setAccount] = useState(view.email);
  const [library, setLibrary] = useState(view.epoch);
  // What was begun for one account, such as a removal to confirm, is not for the next one.
  if (account !== view.email) {
    setAccount(view.email);
    setActionError('');
    setExportStatus('');
    setConfirming(undefined);
    setRemoveLocalCopies(false);
  }
  // Nor is a removal for the library that follows one that was removed in another tab.
  if (library !== view.epoch) {
    setLibrary(view.epoch);
    setConfirming(undefined);
  }
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    void controller.start();
  }, [controller]);
  // Coming back from Google: bring the sign-in result into view at the top of this section.
  useEffect(() => {
    if (view.signInResult) section.current?.scrollIntoView({ block: 'start' });
  }, [view.signInResult]);
  const attempt = async (work: () => Promise<unknown>) => {
    setActionError('');
    try {
      await work();
    } catch (cause) {
      setActionError(plainMessage(cause));
    }
  };
  const act = (work: () => Promise<unknown>) => async () => {
    setBusy(true);
    await attempt(work);
    setBusy(false);
  };
  /** A sync can take long, and it can be paused or signed out of, so it holds nothing up. */
  const sync = (work: () => Promise<unknown>) => () => void attempt(work);
  const signedIn = view.status === 'signed-in';
  const on = signedIn && view.included && !view.paused && !view.needsResync;
  const error = actionError || view.error;
  const tryAgain = (
    <button className="button secondary" disabled={busy} onClick={act(() => controller.activate())}>
      Try again
    </button>
  );
  const keptItems = view.cloudOnly.filter((item) => view.offlineIds.includes(item.globalId));
  const keptOffline = keptItems.length > 0 && (
    <>
      <h3 id="kept-offline-title">Kept offline</h3>
      <ul className="cloud-library" aria-labelledby="kept-offline-title">
        {keptItems.map((item) => (
          <li key={item.globalId}>
            <div className="cloud-item-copy">
              <strong className="cloud-item-title">{item.title}</strong>
              <span className="item-meta">
                {kindNames[item.kind ?? ''] ?? 'Item'} · {bytes(item.byteLength ?? 0)}
              </span>
            </div>
            <div className="cloud-item-actions">
              <button
                className="button secondary"
                aria-label={`Open ${item.title}`}
                onClick={() => {
                  enterViewer();
                  controller.open(item.globalId);
                }}
              >
                Open
              </button>
              <button
                className="button secondary"
                aria-label={`Download ${item.title}`}
                disabled={busy}
                onClick={act(async () => {
                  const { blob, name } = await controller.download(item.globalId);
                  downloadBlob(blob, name);
                  notify('Download started. Check your downloads.');
                })}
              >
                Download
              </button>
            </div>
          </li>
        ))}
      </ul>
    </>
  );

  return (
    <section className="surface settings-section" aria-labelledby="autosync-title" ref={section}>
      <div className="section-title">
        <div>
          <h2 id="autosync-title">Auto-sync</h2>
          <p>Pilot. Keep your library on every device you sign in to.</p>
        </div>
        <span className={`status ${on ? 'ready' : 'queued'}`}>
          {on
            ? 'On'
            : view.paused && signedIn
              ? 'Paused'
              : view.status === 'local-only'
                ? 'Local only'
                : view.status === 'offline'
                  ? 'Offline'
                  : 'Not syncing'}
        </span>
      </div>

      {view.signInResult && (
        <p className="notice error" role="alert">
          {view.signInResult}
        </p>
      )}

      {view.status !== 'local-only' && view.hosting && <HostingNotice hosting={view.hosting} />}

      {/* Only useful before signing in, and where that is possible: it explains how. */}
      {view.entry === 'insiit' &&
        !signedIn &&
        view.status !== 'unavailable' &&
        view.status !== 'offline' && (
          <p className="notice" role="status">
            You opened AnyRecall from INSIIT. INSIIT does not sign you in here. Set up Auto-sync to
            sign in with your IITGN Google account.
          </p>
        )}
      {view.status === 'local-only' && (
        <>
          <p>
            Local only. Your library stays on this device. Set up Auto-sync to contact the pilot
            service and sign in. Nothing uploads until you include your library.
          </p>
          {/* No server was asked, so nothing about one is known yet. */}
          <p>
            Cloud access and export end when the server closes. Once Auto-sync is set up, this page
            says who runs the server and when it closes, if a date is set.
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={act(() => controller.activate())}
          >
            Set up Auto-sync
          </button>
        </>
      )}

      {view.status === 'loading' && <p>Checking Auto-sync…</p>}

      {view.status === 'unavailable' && (
        <>
          <p>
            Local only. Your library stays on this device. The Auto-sync service cannot be reached.
            If this device is offline, connect it and try again.
          </p>
          {keptOffline}
          {tryAgain}
        </>
      )}

      {view.status === 'offline' && (
        <>
          <p role="status">
            Offline. The sync service cannot be reached. Items you kept offline for {view.email}{' '}
            still open on this device.
          </p>
          {keptOffline}
          {tryAgain}
        </>
      )}

      {(view.status === 'signed-out' ||
        view.status === 'unavailable' ||
        view.status === 'offline') && (
        <div className="sync-choice">
          <button
            className="button secondary"
            disabled={busy}
            aria-describedby="local-only-help"
            onClick={act(() => controller.useLocalOnly())}
          >
            Use Local only
          </button>
          <p className="field-help" id="local-only-help">
            {view.status === 'signed-out'
              ? 'Keep everything on this device. You can turn on Auto-sync later.'
              : 'Keep everything on this device.'}
          </p>
        </div>
      )}

      {view.status === 'signed-out' && (
        <>
          <p>
            Your library stays on this device until you include it. Sign in with your IITGN account
            to keep a private copy in the cloud and open it on your other devices.
          </p>
          {view.signInMode === 'dev' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => controller.signInDev(email))();
              }}
            >
              <label>
                IITGN email
                <input
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <button className="button primary" disabled={busy}>
                Sign in (development)
              </button>
              <p className="field-help">
                Development sign-in: this server runs without Google. Any typed IITGN email can sign
                in.
              </p>
            </form>
          ) : view.googleReady ? (
            <>
              <button
                className="button primary"
                disabled={busy}
                onClick={() => controller.signInGoogle()}
              >
                Sign in with Google
              </button>
              <p className="field-help">
                You go to Google to choose your IITGN account, then come back here.
              </p>
            </>
          ) : (
            <p className="field-help">Google sign-in is not configured on this server yet.</p>
          )}
        </>
      )}

      {signedIn && (
        <>
          <p>Signed in as {view.email}.</p>
          {view.needsResync ? (
            <div className="notice" role="status">
              <span>
                Your cloud library was removed or reset. Nothing is uploaded from this device until
                you start again.
              </span>
              <button
                className="button secondary"
                disabled={busy}
                onClick={act(() => controller.startAgain())}
              >
                Start again
              </button>
            </div>
          ) : !view.included ? (
            <>
              <p>
                Nothing is uploaded until you include this device&apos;s library. Originals, titles,
                extracted text and embeddings then go to your private cloud library on this server.
                Processing and search stay on your devices. Authorized project operators can access
                cloud content, and so can whoever runs this server, unless it is end-to-end
                encrypted. Read the <a href="#/privacy">Privacy Policy</a> and{' '}
                <a href="#/terms">Terms and Conditions</a> before including your library.
              </p>
              <IncludeLibrary
                controller={controller}
                encrypted={view.encryption.on}
                notify={notify}
              />
            </>
          ) : view.paused ? (
            <p role="status">
              Sync is paused on this device. Nothing is sent or received until you resume.
            </p>
          ) : view.encryption.on && !view.encryption.unlocked ? (
            <p role="status">Auto-sync is waiting for your library&apos;s key on this device.</p>
          ) : (
            <p role="status">
              Auto-sync is on. {view.syncedCount} item{view.syncedCount === 1 ? '' : 's'} synced
              {view.syncing ? '. Syncing…' : '.'}
            </p>
          )}
          {view.blocked && (
            <p className="notice error">
              Sync is paused: this account is linked to a different library on this device.
            </p>
          )}
          {view.included && !view.needsResync && (
            <EncryptionPanel
              key={view.epoch}
              controller={controller}
              encryption={view.encryption}
              notify={notify}
            />
          )}
          {view.conflicts.map((conflict) => (
            <p className="notice" key={`${conflict.title}-${conflict.remoteTitle}`}>
              Renamed on two devices: “{conflict.title}” here, “{conflict.remoteTitle}” on another
              device. Rename it here to keep one title.
            </p>
          ))}
          {on && view.refused.length > 0 && (
            <p className="notice">
              {view.refused.length === 1
                ? `The server did not accept “${view.refused[0]}”. It is`
                : `The server did not accept ${view.refused.length} items, such as “${view.refused[0]}”. They are`}{' '}
              still on this device. Choose Sync now to try again.
            </p>
          )}
          {view.cloudOnly.length > 0 && (
            <>
              <h3 id="cloud-library-title">In your cloud library</h3>
              <ul className="cloud-library" aria-labelledby="cloud-library-title">
                {view.cloudOnly.map((item) => {
                  const kept = view.offlineIds.includes(item.globalId);
                  const deleting = confirming === `delete:${item.globalId}`;
                  return (
                    <li key={item.globalId}>
                      <div className="cloud-item-copy">
                        <strong className="cloud-item-title">{item.title}</strong>
                        <span className="item-meta">
                          {kindNames[item.kind ?? ''] ?? 'Item'} · {bytes(item.byteLength ?? 0)}
                          {kept ? ' · Kept offline' : ''}
                          {view.encryption.on && view.botItems.includes(item.globalId)
                            ? ' · Sent through Telegram, readable by the pilot service'
                            : ''}
                        </span>
                      </div>
                      <div className="cloud-item-actions">
                        <button
                          className="button secondary"
                          aria-label={`Open ${item.title}`}
                          onClick={() => {
                            enterViewer();
                            controller.open(item.globalId);
                          }}
                        >
                          Open
                        </button>
                        <button
                          className="button secondary"
                          aria-label={`Download ${item.title}`}
                          disabled={busy}
                          onClick={act(async () => {
                            const { blob, name } = await controller.download(item.globalId);
                            downloadBlob(blob, name);
                            notify('Download started. Check your downloads.');
                          })}
                        >
                          Download
                        </button>
                        <button
                          className="button secondary"
                          aria-label={`${kept ? 'Remove download of' : 'Keep offline'} ${item.title}`}
                          disabled={busy}
                          onClick={act(async () => {
                            if (kept) {
                              await controller.removeDownload(item.globalId);
                              notify(
                                'Offline copy removed from this device. It stays in your cloud library.',
                              );
                            } else {
                              await controller.keepOffline(item.globalId);
                              notify('Kept offline. It now opens on this device without internet.');
                            }
                          })}
                        >
                          {kept ? 'Remove download' : 'Keep offline'}
                        </button>
                        <button
                          className="button secondary"
                          aria-label={`${deleting ? 'Confirm deleting' : 'Delete'} ${item.title} from your cloud library`}
                          disabled={busy}
                          onClick={
                            deleting
                              ? act(async () => {
                                  setConfirming(undefined);
                                  await controller.deleteCloudItem(item.globalId);
                                  notify('Deleted from your cloud library.');
                                })
                              : () => setConfirming(`delete:${item.globalId}`)
                          }
                        >
                          {deleting ? 'Confirm delete' : 'Delete'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <p>
            Export downloads every cloud original and its metadata in an unencrypted ZIP. Large
            libraries use several ZIPs; allow multiple downloads if your browser asks. Restore each
            ZIP through the local library&apos;s import control in Settings.
          </p>
          <div className="button-row">
            <button
              className="button secondary"
              disabled={busy}
              onClick={act(async () => {
                setExportStatus('Preparing your cloud export…');
                try {
                  const archives = await controller.exportCloudLibrary();
                  for (const [index, archive] of archives.entries()) {
                    downloadBlob(archive, `anyrecall-cloud-${index + 1}.zip`);
                  }
                  setExportStatus(
                    `${archives.length} export ZIP${archives.length === 1 ? '' : 's'} ready. Check your downloads.`,
                  );
                } catch (cause) {
                  setExportStatus('');
                  throw cause;
                }
              })}
            >
              Export cloud library
            </button>
            {view.included && !view.needsResync && (
              <>
                {!view.paused && (
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={sync(async () => {
                      const summary = syncSummary(await controller.syncNow(true));
                      if (summary) notify(summary);
                    })}
                  >
                    Sync now
                  </button>
                )}
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={sync(() => controller.setPaused(!view.paused))}
                >
                  {view.paused ? 'Resume sync' : 'Pause sync on this device'}
                </button>
              </>
            )}
            <button
              className="button secondary"
              disabled={busy}
              onClick={act(async () => {
                const removed = removeLocalCopies;
                await controller.signOut(removed);
                notify(
                  removed
                    ? "Signed out. This account's offline copies and sync data were removed from this device. Your library on this device is unchanged."
                    : 'Signed out. Your library on this device is unchanged.',
                );
              })}
            >
              Sign out
            </button>
          </div>
          {exportStatus && <p role="status">{exportStatus}</p>}
          <label className="sync-signout-choice">
            <input
              type="checkbox"
              aria-describedby="signout-help"
              checked={removeLocalCopies}
              onChange={(e) => setRemoveLocalCopies(e.target.checked)}
            />
            <span>
              When signing out, also remove this account&apos;s offline copies and sync data from
              this device
            </span>
          </label>
          <p className="field-help" id="signout-help">
            This device then no longer knows which of its items are in your cloud library. If you
            include its library again later, they are uploaded again, next to the earlier copies.
          </p>
          {view.included && !view.needsResync && (
            <div className="notice error">
              {confirming === 'vault' ? (
                <>
                  <span>
                    This deletes every cloud copy for this account. Items saved on each device stay
                    there. Devices stop syncing until you start again.
                  </span>
                  <button
                    className="button danger"
                    disabled={busy}
                    onClick={act(async () => {
                      setConfirming(undefined);
                      await controller.removeCloudLibrary();
                    })}
                  >
                    Yes, remove cloud library
                  </button>
                </>
              ) : (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => setConfirming('vault')}
                >
                  Remove cloud library
                </button>
              )}
            </div>
          )}
        </>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {view.signOutPending && (
        <button
          className="button secondary"
          disabled={busy}
          onClick={act(() => controller.finishSignOut())}
        >
          Sign out again
        </button>
      )}
    </section>
  );
}
