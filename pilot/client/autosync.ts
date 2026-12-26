// Auto-sync for the app: sign-in, explicit inclusion, a sync loop and the cloud list.
// UI-agnostic; the Settings section subscribes to its view.
import type { AnyRecallServices } from '../../src/app/services';
import type { IndexedSegment, ItemKind, SearchableSegment, SourceLocation } from '../../src/shared';
import { plainMessage } from '../../src/app/plainError';
import type { HostingInfo } from '../contract/hosting';
import {
  ApiFailure,
  createApiClient,
  isSessionChanged,
  type ApiClient,
  type ChangeItem,
  type SessionInfo,
} from './api';
import { applyEntry, type BotChannel, type SignInResult } from './entry';
import { IndexedDbSyncStateStore } from './idb';
import { repositoryLibrary } from './library';
import { SyncEngine, type PairingProgress, type SyncResult } from './sync';

export interface AutoSyncView {
  /** `offline`: the service cannot be reached; the last account's kept items are shown. */
  status: 'local-only' | 'loading' | 'unavailable' | 'offline' | 'signed-out' | 'signed-in';
  signInMode?: 'google' | 'dev';
  /** Google sign-in is configured on this server. */
  googleReady: boolean;
  /** Who runs this server and until when, if its operator says so. */
  hosting?: HostingInfo;
  /** The user arrived through the INSIIT link. */
  entry?: 'insiit';
  /** Offer that user one tap to Google sign-in: not signed in, and not declined before. */
  signInOffer?: boolean;
  /** The cloud item open in the viewer, and where in it. */
  opened?: { globalId: string; location?: SourceLocation };
  email?: string;
  included: boolean;
  syncing: boolean;
  syncedCount: number;
  /** Cloud items that are not saved on this device. */
  cloudOnly: ChangeItem[];
  conflicts: { title: string; remoteTitle: string }[];
  /** Titles of this device's items that the server refused; Sync now sends them again. */
  refused: string[];
  blocked: boolean;
  /** Sync paused on this device. */
  paused: boolean;
  /** The cloud library was removed or reset; nothing syncs until the user starts again. */
  needsResync: boolean;
  /** Cloud items kept on this device for offline use. */
  offlineIds: string[];
  /** Sign-out could not reach the server, so its session may still be valid. */
  signOutPending: boolean;
  /**
   * End-to-end encryption of the cloud library, as of the last sync pass: whether it is on,
   * and whether this device has the key (docs/pilot/e2ee-design.md).
   */
  encryption: { on: boolean; unlocked: boolean };
  /** Items the Telegram bot saved; in an encrypted library they are labelled as readable. */
  botItems: string[];
  error?: string;
  /** How a Google sign-in that came back without a session ended. */
  signInResult?: string;
}

const SYNC_EVERY_MS = 15_000;
const RETRYING_MESSAGE = 'Some changes could not be sent yet. Retrying.';
/** Nothing of an account left on screen. */
const SIGNED_OUT_VIEW = {
  email: undefined,
  opened: undefined,
  included: false,
  syncedCount: 0,
  cloudOnly: [],
  conflicts: [],
  refused: [],
  blocked: false,
  paused: false,
  needsResync: false,
  offlineIds: [],
  encryption: { on: false, unlocked: false },
  botItems: [],
} satisfies Partial<AutoSyncView>;

/** The engine hook search uses to include cloud items (see LocalEngine.extraSegments). */
interface CloudSearchHook {
  extraSegments?: (kind?: ItemKind) => Promise<SearchableSegment[]>;
}
/** The app's Dexie repository exposes its segments table; other repositories do not. */
interface WithSegments {
  database?: {
    segments: {
      where(index: string): { equals(value: string): { toArray(): Promise<IndexedSegment[]> } };
    };
  };
}

const controllers = new WeakMap<AnyRecallServices, AutoSyncController>();
/** One controller per app, so syncing continues on every screen, not only Settings. */
export function getAutoSync(services: AnyRecallServices) {
  let controller = controllers.get(services);
  if (!controller) {
    controller = new AutoSyncController(services);
    controllers.set(services, controller);
  }
  return controller;
}
const LIBRARY_ID_KEY = 'pilot-library-id';
const ACTIVATED_KEY = 'pilot-auto-sync-activated';
const OFFER_DECLINED_KEY = 'pilot-sign-in-offer-declined';
/** The account last signed in here, so its kept-offline items open without a network. */
const LAST_ACCOUNT_KEY = 'pilot-last-account';
/** Set until the server confirms sign-out; while set, the old session is never restored. */
const SIGN_OUT_PENDING_KEY = 'pilot-sign-out-pending';
const SIGN_OUT_PENDING_MESSAGE =
  'Could not reach the sync service to sign out, so this device may still be signed in. Connect to the internet and sign out again.';
const SIGN_OUT_PENDING_REMOVED_MESSAGE =
  'Synced copies were removed from this device, but the sync service could not be reached to sign out, so this device may still be signed in. Connect to the internet and sign out again.';

export class AutoSyncController {
  private api: ApiClient;
  private view: AutoSyncView = {
    status: 'local-only',
    googleReady: false,
    included: false,
    syncing: false,
    syncedCount: 0,
    cloudOnly: [],
    conflicts: [],
    refused: [],
    blocked: false,
    paused: false,
    needsResync: false,
    offlineIds: [],
    signOutPending: false,
    encryption: { on: false, unlocked: false },
    botItems: [],
  };
  private listeners = new Set<() => void>();
  private engine?: SyncEngine;
  private state?: IndexedDbSyncStateStore;
  private session?: SessionInfo;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribeLibrary?: () => void;
  private debounce?: ReturnType<typeof setTimeout>;
  private running?: Promise<SyncResult | undefined>;
  private started?: Promise<void>;

  constructor(
    private services: AnyRecallServices,
    private apiBase = '/api/v1',
  ) {
    this.api = createApiClient({ base: apiBase });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getView = () => this.view;
  private set(patch: Partial<AutoSyncView>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  /** Safe to call more than once; the first call does the work. */
  start() {
    this.started ??= this.resumeActivated().then(() => this.offerSignIn());
    return this.started;
  }

  /**
   * INSIIT can open its link where AnyRecall is already open. Only the address changes then, so
   * it is read again.
   */
  private arriveAgain = () => {
    if (applyEntry().from !== 'insiit') return;
    this.set({ entry: 'insiit' });
    void this.start().then(() => this.offerSignIn());
  };

  private async offerSignIn() {
    if (this.view.entry !== 'insiit' || this.view.signOutPending) return;
    if (await this.services.preferences.get<boolean>(OFFER_DECLINED_KEY)) return;
    // A session lasts hours, so a student who uses Auto-sync often returns signed out.
    if (this.view.status === 'local-only' || this.view.status === 'signed-out')
      this.set({ signInOffer: true });
  }

  async declineSignInOffer() {
    // Saved before it disappears, so leaving at once does not lose the choice.
    await this.services.preferences.set(OFFER_DECLINED_KEY, true).catch(() => {
      /* Not remembered; the offer can return on a later visit. */
    });
    this.set({ signInOffer: false });
  }

  /**
   * The offer's one tap is the explicit choice to contact the service (P01), then goes on to
   * Google. False when that leads nowhere: no Google sign-in on this server, a service that
   * cannot be reached, or a session that turned out to be valid.
   */
  async acceptSignInOffer(go?: (url: string) => void) {
    await this.activate();
    if (this.view.status === 'signed-out' && this.view.googleReady) {
      this.signInGoogle(go);
      return true;
    }
    this.set({ signInOffer: false });
    return false;
  }

  private async resumeActivated() {
    // Drops entry and credential-like parameters from the address before anything else runs.
    const entry = typeof location !== 'undefined' ? applyEntry() : undefined;
    if (typeof window !== 'undefined') window.addEventListener('hashchange', this.arriveAgain);
    if (entry?.from === 'insiit') this.set({ entry: 'insiit' });
    if (entry?.signIn) this.set({ signInResult: SIGN_IN_MESSAGES[entry.signIn] });
    if (entry?.signedIn) await this.confirmBotSignIn(entry.signedIn);
    if (await this.services.preferences.get<boolean>(SIGN_OUT_PENDING_KEY)) {
      this.set({ signOutPending: true, error: SIGN_OUT_PENDING_MESSAGE });
      // Finishing an earlier sign-out does not wait for the user to turn sync on again.
      if (!(await this.services.preferences.get<boolean>(ACTIVATED_KEY))) {
        await this.finishSignOut();
        return;
      }
    }
    if (await this.services.preferences.get<boolean>(ACTIVATED_KEY)) await this.begin();
  }

  /**
   * After a WhatsApp or Telegram link (`signin=whatsapp`, `signin=telegram`), Auto-sync counts as
   * chosen only if the server really has a session from that same channel's link for this
   * browser (a WhatsApp vault, or an account session opened from a Telegram link): the parameter
   * alone, which any link can carry, changes nothing. With such a session the server replaced any
   * earlier one, so an unfinished sign-out has nothing left to end. Including this device's
   * library stays a separate choice (P02).
   */
  private async confirmBotSignIn(channel: BotChannel) {
    let session: SessionInfo | undefined;
    try {
      session = await this.api.restoreSession();
    } catch {
      return;
    }
    const fromLink =
      channel === 'whatsapp'
        ? session?.kind === 'whatsapp'
        : session?.via === 'telegram' && session.kind === undefined;
    if (!fromLink) return;
    await this.services.preferences.set(SIGN_OUT_PENDING_KEY, false);
    await this.services.preferences.set(ACTIVATED_KEY, true);
  }

  /** Explicit permission to contact the sync service; library inclusion is a separate choice. */
  async activate() {
    await this.start();
    this.set({ signInResult: undefined });
    await this.services.preferences.set(ACTIVATED_KEY, true);
    await this.begin();
  }

  private async begin() {
    this.set({ status: 'loading' });
    try {
      const config = await this.api.config();
      this.set({
        signInMode: config.signIn,
        googleReady: config.signIn === 'google',
        hosting: config.hosting ?? {},
      });
    } catch (cause) {
      await this.unreachable(cause);
      return;
    }
    if (this.view.signOutPending && !(await this.finishSignOut())) {
      this.set({ status: 'unavailable' });
      return;
    }
    let session: SessionInfo | undefined;
    try {
      session = await this.api.restoreSession();
    } catch (cause) {
      await this.unreachable(cause);
      return;
    }
    if (session) {
      await this.attach(session);
      return;
    }
    // The session ended on the server (expired or signed out elsewhere): stop showing this
    // account's kept items to whoever opens the app offline next.
    await this.services.preferences.set(LAST_ACCOUNT_KEY, undefined);
    this.set({ status: 'signed-out' });
  }

  /**
   * Only a request that never got an answer means the device is offline. A server that answers
   * with an error is reachable but failing, so it is reported as unavailable, not offline.
   */
  private async unreachable(cause: unknown) {
    if (cause instanceof ApiFailure) this.set({ status: 'unavailable' });
    else await this.openOffline();
  }

  /**
   * Ends a session that an earlier sign-out could not reach the server to end. True once the
   * server has no session for this device.
   */
  async finishSignOut() {
    try {
      // Restoring only fetches the CSRF token that sign-out needs; nothing is attached.
      if (await this.api.restoreSession()) await this.api.signOut();
    } catch {
      this.set({ signOutPending: true, error: SIGN_OUT_PENDING_MESSAGE });
      return false;
    }
    await this.services.preferences.set(SIGN_OUT_PENDING_KEY, false);
    this.set({ signOutPending: false, error: undefined });
    return true;
  }

  /** Without the service, opens the last account's local state so kept items still open. */
  private async openOffline() {
    const last = await this.services.preferences.get<{ account: string; email: string }>(
      LAST_ACCOUNT_KEY,
    );
    if (!last || this.view.signOutPending) {
      this.set({ status: 'unavailable' });
      return;
    }
    await this.connect(last.account);
    this.set({ status: 'offline', email: last.email });
    await this.refresh();
  }

  /** Leave setup without contacting sign-in or polling again on the next reload. */
  async useLocalOnly() {
    await this.services.preferences.set(ACTIVATED_KEY, false);
    await this.services.preferences.set(OFFER_DECLINED_KEY, true);
    this.detach();
    this.set({
      status: 'local-only',
      error: undefined,
      signInResult: undefined,
      signInOffer: false,
    });
  }

  /** Leaves for Google; the server finishes sign-in and brings the user back to Settings. */
  signInGoogle(go: (url: string) => void = (url) => location.assign(url)) {
    if (!this.view.googleReady) return;
    this.set({ signInResult: undefined });
    go(`${this.apiBase}/auth/google/start`);
  }

  async signInDev(email: string) {
    await this.signIn(() => this.api.devToken(email.trim()));
  }

  private async signIn(token: () => Promise<string>) {
    this.set({ error: undefined, signInResult: undefined });
    try {
      await this.attach(await this.api.signIn(await token()));
    } catch (cause) {
      this.set({ status: 'signed-out', error: messageFor(cause) });
    }
  }

  private async attach(session: SessionInfo) {
    await this.connect(session.account);
    this.session = session;
    await this.services.preferences.set(LAST_ACCOUNT_KEY, {
      account: session.account,
      email: session.email,
    });
    // The latest choice counts: once this session ends, an earlier refusal hides no offer.
    await this.services.preferences.set(OFFER_DECLINED_KEY, false);
    this.set({
      status: 'signed-in',
      email: session.email,
      error: undefined,
      signInOffer: false,
    });
    await this.refresh();
    if (this.view.included) this.startLoop();
    else if (session.kind === 'whatsapp') {
      // The read-only pass runs now and then on the usual schedule, so items sent to the bot
      // meanwhile appear without a reload.
      this.startLoop();
      void this.syncNow();
    }
  }

  /** Opens an account's sync state on this device and the engine over it. */
  private async connect(account: string) {
    this.detach();
    let libraryId = await this.services.preferences.get<string>(LIBRARY_ID_KEY);
    if (!libraryId) {
      libraryId = globalThis.crypto.randomUUID();
      await this.services.preferences.set(LIBRARY_ID_KEY, libraryId);
    }
    const database = (this.services.library as WithSegments).database;
    const library = repositoryLibrary(
      this.services.library,
      database ? (id) => database.segments.where('itemId').equals(id).toArray() : undefined,
    );
    this.state = new IndexedDbSyncStateStore(account);
    this.engine = new SyncEngine({
      // Bound to this account: every tab shares one session cookie, so after another tab signs
      // in as someone else, the server refuses this engine's requests instead of answering them
      // with that account's library, which would land in this account's state (#65).
      api: this.api.forAccount(account),
      // A rename from another device changes what search embeds, so re-index it.
      library: {
        ...library,
        renameItem: async (id, title) => {
          await library.renameItem(id, title);
          void this.services.engine.indexItem(id);
        },
      },
      state: this.state,
      remoteIndex: this.state.remoteIndex,
      offline: this.state.offline,
      vaultSecret: this.state.vaultSecret,
      libraryId,
    });
    const engine = this.engine;
    (this.services.engine as CloudSearchHook).extraSegments = async (kind) =>
      (await engine.cloudSegments()).filter((segment) => !kind || segment.itemKind === kind);
  }

  /** Resolves true once the library is included and its first sync pass has run. */
  async include(): Promise<boolean> {
    if (!this.engine || !this.session) return false;
    try {
      await this.engine.include(this.session.vault.epoch);
    } catch (cause) {
      this.set({ error: messageFor(cause) });
      return false;
    }
    this.startLoop();
    await this.syncNow();
    return true;
  }

  /**
   * Includes this device's library with end-to-end encryption on from the start. Encryption is
   * turned on first and the library is included only once that worked, so its first upload is
   * already sealed and nothing of it is ever uploaded readable. Resolves true once included.
   */
  async includeEncrypted(): Promise<boolean> {
    const engine = this.engine;
    const session = this.session;
    if (!engine || !session) return false;
    try {
      await this.onAccount(() => engine.turnOnEncryption(session.vault.epoch));
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.code === 'INVALID_INPUT')
        throw new Error(
          "Your cloud library is already end-to-end encrypted. Include this device's library, then enter its recovery code.",
          { cause },
        );
      throw cause;
    }
    return this.include();
  }

  /**
   * One sync pass at a time; later calls wait for the current one. Resolves with the pass's
   * result, or undefined when it did not run or failed (the view then explains why).
   * `retryRefused` is for when the student asks for it: it sends refused items again, in a pass of
   * its own when one is running that does not.
   */
  syncNow(retryRefused = false): Promise<SyncResult | undefined> {
    if (this.running)
      return retryRefused ? this.running.then(() => this.syncNow(true)) : this.running;
    const { engine, session } = this;
    if (!engine) return Promise.resolve(undefined);
    let changed = false;
    this.running = (async () => {
      this.set({ syncing: true });
      try {
        const result = await this.withSyncLock(() =>
          // A WhatsApp vault lists its items before (and without) including this device.
          session?.kind === 'whatsapp' && !this.view.included
            ? engine.browse(session.vault.epoch)
            : engine.runOnce(retryRefused),
        );
        if (!result || this.engine !== engine) return undefined;
        this.set({
          blocked: result.blocked === 'library-mismatch',
          error: result.quotaExceeded
            ? 'Your cloud library is full. New items wait on this device until you delete something from the cloud library.'
            : result.failed > (result.refused ?? 0)
              ? RETRYING_MESSAGE
              : undefined,
        });
        return result;
      } catch (cause) {
        // Once the student has signed out here, a refusal or a closed database is no news.
        if (this.engine !== engine) return undefined;
        if (isSessionChanged(cause)) changed = true;
        else this.set({ error: messageFor(cause) });
        return undefined;
      } finally {
        await this.refresh().catch((cause: unknown) => this.set({ error: messageFor(cause) }));
        this.set({ syncing: false });
        this.running = undefined;
        if (changed && this.engine === engine) {
          await this.followSession();
          // Still the same student, signed in again in another tab: the next pass sends the rest.
          if (this.engine === engine) this.set({ error: RETRYING_MESSAGE });
        }
      }
    })();
    return this.running;
  }

  /**
   * The browser's one session changed. If another tab signed in as a different account, this tab
   * stops using the old account's state and shows the account signed in now, as every other tab
   * does; if the session ended, it shows that. Nothing of a new account was written to the old
   * one's state, because the server refused the old engine's requests. If the same student signed
   * in again, asking for the session is enough: the client then has its new CSRF token.
   */
  private async followSession() {
    let session: SessionInfo | undefined;
    try {
      session = await this.api.restoreSession();
    } catch {
      return;
    }
    if (session?.account === this.session?.account) return;
    if (session) {
      await this.attach(session);
      return;
    }
    this.detach();
    await this.services.preferences.set(LAST_ACCOUNT_KEY, undefined);
    this.set({ ...SIGNED_OUT_VIEW, status: 'signed-out' });
  }

  /** Runs an action on the engine; a refusal because the session changed follows the change. */
  private async onAccount<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      if (isSessionChanged(cause)) await this.followSession();
      throw cause;
    }
  }

  async download(globalId: string): Promise<{ blob: Blob; name: string }> {
    if (!this.engine) throw new Error('Sign in first.');
    const item = this.view.cloudOnly.find((candidate) => candidate.globalId === globalId);
    const engine = this.engine;
    const bytes = await this.onAccount(() => engine.download(globalId));
    return {
      blob: new Blob([bytes as BlobPart], { type: item?.mimeType }),
      name: fileNameFor(item),
    };
  }

  /** Export includes every account original, including items already on this device. */
  async exportCloudLibrary(): Promise<Blob[]> {
    const session = this.session;
    if (!session) throw new Error('Sign in first.');
    const { exportCloudVault } = await import('./export');
    return exportCloudVault({
      api: this.api.forAccount(session.account),
      epoch: session.vault.epoch,
      vault: await this.engine?.sealedReader(),
      assertAccount: () => {
        if (this.session !== session)
          throw new Error('Your account changed. Start the export again.');
      },
    });
  }

  /** Opens a cloud item in the viewer, at a page or time when search found one. */
  open(globalId: string, location?: SourceLocation) {
    this.set({ opened: { globalId, location } });
  }

  closeViewer() {
    if (this.view.opened) this.set({ opened: undefined });
  }

  async setPaused(paused: boolean) {
    await this.engine?.setPaused(paused);
    if (!paused) await this.syncNow();
    else await this.refresh();
  }

  async keepOffline(globalId: string) {
    const engine = this.engine;
    if (engine) await this.onAccount(() => engine.keepOffline(globalId));
    await this.refresh();
  }

  async removeDownload(globalId: string) {
    await this.engine?.removeDownload(globalId);
    await this.refresh();
  }

  async deleteCloudItem(globalId: string) {
    const engine = this.engine;
    if (engine) await this.onAccount(() => engine.deleteCloudItem(globalId));
    await this.refresh();
  }

  // End-to-end encryption (docs/pilot/e2ee-design.md). Each acts on this account's engine; a
  // step that gives this device the key runs a sync pass so the library appears at once.

  private requireEngine() {
    if (!this.engine) throw new Error('Sign in first.');
    return this.engine;
  }

  /** The recovery code to write down, before encryption is turned on (also before including). */
  prepareEncryption() {
    const engine = this.requireEngine();
    const epoch = this.session?.vault.epoch;
    return this.onAccount(() => engine.prepareEncryption(epoch));
  }

  async turnOnEncryption() {
    const engine = this.requireEngine();
    await this.onAccount(() => engine.turnOnEncryption());
    await this.nextPass();
  }

  async unlock(code: string) {
    await this.requireEngine().unlock(code);
    await this.nextPass();
  }

  /** A pass that starts now: one still running began before what just changed. */
  private async nextPass() {
    await this.running;
    await this.syncNow();
  }

  recoveryCode() {
    return this.requireEngine().recoveryCode();
  }

  startPairing() {
    const engine = this.requireEngine();
    return this.onAccount(() => engine.startPairing());
  }

  claimPairing(code: string) {
    const engine = this.requireEngine();
    return this.onAccount(() => engine.claimPairing(code));
  }

  async pairingStep() {
    const engine = this.requireEngine();
    return this.afterPairing(await this.onAccount(() => engine.pairingStep()));
  }

  async confirmPairing() {
    const engine = this.requireEngine();
    return this.afterPairing(await this.onAccount(() => engine.confirmPairing()));
  }

  async cancelPairing() {
    await this.engine?.cancelPairing();
  }

  private async afterPairing(progress: PairingProgress) {
    if (progress.stage === 'done') await this.nextPass();
    return progress;
  }

  async removeCloudLibrary() {
    const engine = this.engine;
    if (!engine || !this.session) return;
    const { vault } = await this.onAccount(() => engine.removeCloudLibrary());
    this.session = { ...this.session, vault };
    this.stopLoop();
    await this.refresh();
  }

  /** After the cloud library was removed elsewhere: forget old cloud state, opted out. */
  async startAgain() {
    const session = await this.api.restoreSession();
    if (!session || !this.engine) return;
    // Another tab signed in as someone else meanwhile: show that account, reset nothing.
    if (session.account !== this.session?.account) {
      await this.attach(session);
      return;
    }
    this.session = session;
    await this.engine.startAgain(session.vault.epoch);
    this.stopLoop();
    await this.refresh();
  }

  /** `removeLocalCopies` also deletes this account's sync state and offline copies here. */
  async signOut(removeLocalCopies = false) {
    await this.services.preferences.set(ACTIVATED_KEY, false);
    await this.services.preferences.set(LAST_ACCOUNT_KEY, undefined);
    // Recorded first, so a closed tab or failed request never leaves the session restorable.
    await this.services.preferences.set(SIGN_OUT_PENDING_KEY, true);
    let ended = true;
    const account = this.session?.account;
    try {
      await (account ? this.api.forAccount(account) : this.api).signOut();
    } catch (cause) {
      // No session left on the server is a finished sign-out too, and so is a browser whose
      // session another tab already replaced with a different account's: this account's
      // session is gone, and the other account's is not this tab's to end.
      ended =
        cause instanceof ApiFailure &&
        (cause.code === 'UNAUTHENTICATED' || cause.code === 'ACCOUNT_CHANGED');
    }
    if (ended) await this.services.preferences.set(SIGN_OUT_PENDING_KEY, false);
    const state = this.state;
    this.detach();
    if (removeLocalCopies) await state?.destroy();
    this.set({
      ...SIGNED_OUT_VIEW,
      signOutPending: !ended,
      error: ended
        ? undefined
        : removeLocalCopies
          ? SIGN_OUT_PENDING_REMOVED_MESSAGE
          : SIGN_OUT_PENDING_MESSAGE,
      status: 'local-only',
    });
  }

  dispose() {
    if (typeof window !== 'undefined') window.removeEventListener('hashchange', this.arriveAgain);
    this.detach();
    this.listeners.clear();
  }

  private startLoop() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncNow(), SYNC_EVERY_MS);
    this.unsubscribeLibrary = this.services.subscribeLibrary(
      () => {
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => void this.syncNow(), 800);
      },
      () => undefined,
    );
  }

  /** One tab syncs an account at a time; other tabs skip that pass. */
  private async withSyncLock<T>(work: () => Promise<T>): Promise<T | undefined> {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (!locks || !this.session) return work();
    return locks.request(
      `anyrecall-sync-${this.session.account}`,
      { ifAvailable: true },
      async (lock) => (lock ? work() : undefined),
    );
  }

  private stopLoop() {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.timer = undefined;
    this.unsubscribeLibrary?.();
    this.unsubscribeLibrary = undefined;
  }

  private detach() {
    delete (this.services.engine as CloudSearchHook).extraSegments;
    this.stopLoop();
    this.state?.close();
    this.state = undefined;
    this.engine = undefined;
    this.session = undefined;
  }

  /** Shows this account's state as it is now, or nothing if the student signs out meanwhile. */
  private async refresh() {
    const { engine, state } = this;
    if (!engine || !state) return;
    try {
      const snapshot = await state.load();
      const offlineIds = await engine.offlineIds();
      let encryption = await engine.encryption();
      if (this.engine !== engine) return;
      // Before this device's first pass, the session says whether the library is encrypted.
      if (!encryption.on && this.session?.e2ee) encryption = { on: true, unlocked: false };
      const live = snapshot.mappings.filter((m) => m.state !== 'deleted');
      const mapped = new Set(live.map((m) => m.globalId));
      this.set({
        included: snapshot.included,
        paused: !!snapshot.paused,
        needsResync: !!snapshot.needsResync,
        offlineIds,
        encryption,
        botItems: snapshot.botItems ?? [],
        syncedCount: live.filter((m) => m.state === 'synced').length,
        cloudOnly: Object.values(snapshot.catalogue)
          .filter((item) => !mapped.has(item.globalId))
          .sort((a, b) => (a.title ?? '').localeCompare(b.title ?? '')),
        conflicts: live
          .filter((m) => m.state === 'conflict')
          .map((m) => ({ title: m.syncedTitle, remoteTitle: m.remoteTitle ?? '' })),
        refused: live.filter((m) => m.state === 'failed').map((m) => m.syncedTitle),
      });
    } catch (cause) {
      // Signing out closes the database, also while it is read here.
      if (this.engine === engine) throw cause;
    }
  }
}

const EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'video/mp4': '.mp4',
  'text/plain;charset=utf-8': '.txt',
};

const SIGN_IN_MESSAGES: Record<SignInResult, string> = {
  cancelled: 'Sign-in was cancelled.',
  'not-eligible': 'Only IITGN Google accounts (@iitgn.ac.in) can sign in.',
  failed: 'Sign-in did not finish. Try again.',
};

/** A download name: the title plus the extension of the original's type. */
export function fileNameFor(item?: Pick<ChangeItem, 'title' | 'mimeType'>) {
  return `${item?.title ?? 'original'}${EXTENSIONS[item?.mimeType ?? ''] ?? ''}`;
}

/** What a finished Sync now pass did, or undefined when the view already explains a problem. */
export function syncSummary(result: SyncResult | undefined) {
  if (!result || result.failed || result.quotaExceeded || result.blocked) return undefined;
  if (result.paused || result.needsResync) return undefined;
  const changes = result.uploaded + result.renamed + result.deleted;
  return changes ? `${changes} change${changes === 1 ? '' : 's'} synced.` : 'Up to date.';
}

function messageFor(cause: unknown) {
  if (cause instanceof ApiFailure) {
    if (cause.code === 'NOT_ELIGIBLE')
      return 'Only verified IITGN accounts (@iitgn.ac.in) can sign in.';
    if (cause.code === 'UNAUTHENTICATED') return 'Sign-in did not work. Try again.';
  }
  return plainMessage(cause);
}
