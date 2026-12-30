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
  /** Which of this account's cloud libraries it is: after a removal, the next one is another. */
  epoch?: number;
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
  error: undefined,
  email: undefined,
  epoch: undefined,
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
  /** The account whose state is open here. */
  private account?: string;
  private engine?: SyncEngine;
  private state?: IndexedDbSyncStateStore;
  private session?: SessionInfo;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribeLibrary?: () => void;
  private debounce?: ReturnType<typeof setTimeout>;
  private running?: Promise<SyncResult | undefined>;
  private started?: Promise<void>;
  /** Changes when this tab asks for the session anew or leaves an account: older answers are late. */
  private visit = 0;
  /** Set while this tab asks for the session and opens its account: the visit it began in. */
  private asking?: number;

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
    if (!this.started) {
      this.timer = setInterval(this.lookNow, SYNC_EVERY_MS);
      this.started = this.resumeActivated()
        .then(() => this.offerSignIn())
        .catch(() => undefined); // The next look goes on from here.
    }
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
      await this.signInGoogle(go);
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
    await this.chooseAutoSync();
    await this.begin();
  }

  /** The newest choice counts, also when another tab signed out or chose Local only before it. */
  private chooseAutoSync() {
    return this.services.preferences.set(ACTIVATED_KEY, true);
  }

  /**
   * Asks the service who is signed in, and shows that. `quietly` is for what the student did not
   * ask for in this tab: the screen then stays as it is until there is an answer.
   */
  private async begin(quietly = false) {
    const visit = ++this.visit;
    this.asking = visit;
    if (!quietly) this.set({ status: 'loading' });
    try {
      // The student may have signed out in another tab, and that may be unfinished.
      const signOutPending = !!(await this.services.preferences.get<boolean>(SIGN_OUT_PENDING_KEY));
      if (this.visit !== visit) return;
      if (signOutPending !== this.view.signOutPending) this.set({ signOutPending });
      const config = await this.api.config();
      if (this.visit !== visit) return;
      this.set({
        signInMode: config.signIn,
        googleReady: config.signIn === 'google',
        hosting: config.hosting ?? {},
      });
      if (signOutPending && !(await this.finishSignOut())) {
        if (this.visit === visit) this.set({ status: 'unavailable' });
        return;
      }
      const session = await this.api.restoreSession();
      if (this.visit === visit) await this.show(session);
    } catch (cause) {
      if (this.visit === visit && !quietly) await this.unreachable(cause);
    } finally {
      if (this.asking === visit) this.asking = undefined;
    }
  }

  /** Shows the account the browser is signed in to, or that it is signed in to none. */
  private async show(session?: SessionInfo) {
    if (session) return this.attach(session);
    // The session ended on the server (expired or signed out elsewhere): nothing of its account
    // stays on the screen, nor for whoever opens the app offline next.
    this.leave({ status: 'signed-out' });
    await this.services.preferences.set(LAST_ACCOUNT_KEY, undefined);
  }

  /** Ends all that runs for an account here, and shows nothing of it any more. */
  private leave(view: Partial<AutoSyncView> & Pick<AutoSyncView, 'status'>) {
    this.detach();
    this.set({ ...SIGNED_OUT_VIEW, ...view });
  }

  /**
   * Only a request that never got an answer means the device is offline. A server that answers
   * with an error is reachable but failing, so it is reported as unavailable, not offline. Kept
   * items open either way, and this tab goes on by itself once the service is back.
   */
  private unreachable(cause: unknown) {
    return this.openKept(cause instanceof ApiFailure ? 'unavailable' : 'offline');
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
  private async openKept(status: 'offline' | 'unavailable') {
    const { visit } = this;
    const last = await this.services.preferences.get<{ account: string; email: string }>(
      LAST_ACCOUNT_KEY,
    );
    if (this.visit !== visit) return;
    if (!last || this.view.signOutPending) {
      this.leave({ status: 'unavailable', error: this.view.error });
      return;
    }
    if (!(await this.connect(last.account))) return;
    this.set({ status, email: status === 'offline' ? last.email : undefined });
    await this.refresh();
  }

  /** Leave setup without contacting sign-in or polling again on the next reload. */
  async useLocalOnly() {
    this.detach();
    await this.services.preferences.set(ACTIVATED_KEY, false);
    await this.services.preferences.set(OFFER_DECLINED_KEY, true);
    this.leave({ status: 'local-only', signInResult: undefined, signInOffer: false });
  }

  /** Leaves for Google; the server finishes sign-in and brings the user back to Settings. */
  async signInGoogle(go: (url: string) => void = (url) => location.assign(url)) {
    if (!this.view.googleReady) return;
    this.set({ signInResult: undefined });
    await this.chooseAutoSync().catch(() => {
      /* Not remembered; "Set up Auto-sync" then finds the session. */
    });
    go(`${this.apiBase}/auth/google/start`);
  }

  async signInDev(email: string) {
    await this.signIn(() => this.api.devToken(email.trim()));
  }

  private async signIn(token: () => Promise<string>) {
    this.set({ error: undefined, signInResult: undefined });
    const { visit } = this;
    try {
      await this.chooseAutoSync();
      const session = await this.api.signIn(await token());
      if (this.visit === visit) await this.attach(session);
    } catch (cause) {
      this.leave({ status: 'signed-out', error: messageFor(cause) });
    }
  }

  private async attach(session: SessionInfo) {
    const engine = await this.connect(session.account);
    if (!engine) return;
    // The latest choice counts: once this session ends, an earlier refusal hides no offer.
    await this.services.preferences.set(OFFER_DECLINED_KEY, false);
    if (!(await this.renew(session, engine))) return;
    this.set({
      status: 'signed-in',
      email: session.email,
      error: undefined,
      signInOffer: false,
    });
    this.watchLibrary();
    // The read-only pass of a WhatsApp vault runs now and then on the usual schedule, so items
    // sent to the bot meanwhile appear without a reload.
    if (!this.view.included && this.syncs()) void this.syncNow();
  }

  /**
   * Takes over a session of the account shown here, notes it for the other tabs, and shows the
   * library the account has now. False when the student leaves meanwhile.
   */
  private async renew(session: SessionInfo, engine: SyncEngine) {
    if (this.engine !== engine) return false;
    this.session = session;
    const { preferences } = this.services;
    await preferences.set(LAST_ACCOUNT_KEY, { account: session.account, email: session.email });
    // Signed out in another tab just before: that counts, and nobody finds this account later.
    if (!(await preferences.get<boolean>(ACTIVATED_KEY))) {
      await preferences.set(LAST_ACCOUNT_KEY, undefined);
      if (this.engine === engine) this.leave({ status: 'local-only' });
      return false;
    }
    try {
      await engine.meet(session.vault.epoch);
      await this.refresh();
    } catch (cause) {
      // Leaving closes the database, also while it is written here.
      if (this.engine === engine) throw cause;
    }
    return this.engine === engine;
  }

  /**
   * Opens an account's sync state on this device and the engine over it. Resolves with the
   * engine, or with nothing when the student leaves meanwhile.
   */
  private async connect(account: string) {
    // For another account than before, an open item, for example, does not stay open.
    if (this.account === account) this.detach();
    else this.leave({ status: 'loading' });
    const { visit } = this;
    let libraryId = await this.services.preferences.get<string>(LIBRARY_ID_KEY);
    if (!libraryId) {
      libraryId = globalThis.crypto.randomUUID();
      await this.services.preferences.set(LIBRARY_ID_KEY, libraryId);
    }
    if (this.visit !== visit) return undefined;
    const database = (this.services.library as WithSegments).database;
    const library = repositoryLibrary(
      this.services.library,
      database ? (id) => database.segments.where('itemId').equals(id).toArray() : undefined,
    );
    this.account = account;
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
    return engine;
  }

  /**
   * The epoch of the account's cloud library, or undefined once this tab shows another account.
   * When another tab has removed the library, the shared state is ahead of this tab's session.
   */
  private async currentEpoch(engine: SyncEngine) {
    const { epoch } = await engine.status();
    if (epoch !== undefined && epoch !== this.session?.vault.epoch) await this.followSession();
    return this.engine === engine ? this.session?.vault.epoch : undefined;
  }

  /** Resolves true once the library is included and its first sync pass has run. */
  async include(): Promise<boolean> {
    const { engine } = this;
    if (!engine || !this.session) return false;
    const { epoch: shown, encryption } = this.view;
    try {
      const epoch = await this.currentEpoch(engine);
      if (epoch === undefined) return false;
      // The screen said that nothing readable is uploaded. That was about another library.
      if (encryption.on && epoch !== shown)
        throw new Error(
          "Your cloud library was removed, so it is not end-to-end encrypted any more. Choose again how to include this device's library.",
        );
      return await this.includeIn(epoch, engine);
    } catch (cause) {
      this.set({ error: messageFor(cause) });
      return false;
    }
  }

  /** Includes this device's library in the cloud library of that epoch, never in a later one. */
  private async includeIn(epoch: number, engine: SyncEngine) {
    await engine.include(epoch);
    // Shown before the first pass, which can take long: until then nothing said that it uploads.
    await this.refresh();
    await this.nextPass();
    const { included, needsResync } = this.view;
    return this.engine === engine && included && !needsResync;
  }

  /**
   * Includes this device's library with end-to-end encryption on from the start. Encryption is
   * turned on first and the library is included only once that worked, so its first upload is
   * already sealed and nothing of it is ever uploaded readable. `shown` is the recovery code the
   * student wrote down. Resolves true once included.
   */
  async includeEncrypted(shown?: string): Promise<boolean> {
    const engine = this.engine;
    if (!engine || !this.session) return false;
    const epoch = await this.currentEpoch(engine);
    if (epoch === undefined) return false;
    try {
      await this.onAccount(() => engine.turnOnEncryption(epoch, shown));
    } catch (cause) {
      const code = cause instanceof ApiFailure ? cause.code : undefined;
      if (code !== 'INVALID_INPUT' && code !== 'VAULT_RESET') throw cause;
      // Another device encrypted or removed the library since this one signed in.
      await this.followSession();
      throw new Error(
        code === 'INVALID_INPUT'
          ? "Your cloud library is already end-to-end encrypted. Include this device's library, then enter its recovery code."
          : "Your cloud library was removed on another device, so that recovery code can no longer be used. Include this device's library again to get a new one.",
        { cause },
      );
    }
    return this.includeIn(epoch, engine);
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
    let removed = false;
    this.running = (async () => {
      this.set({ syncing: true });
      try {
        const result = await this.withSyncLock(() =>
          // A WhatsApp vault lists its items before (and without) including this device.
          session?.kind === 'whatsapp' && !this.view.included
            ? engine.browse(session.vault.epoch)
            : engine.runOnce(retryRefused),
        );
        if (this.engine !== engine) return undefined;
        if (!result) {
          // Another tab is sending right now. What is said here was about an earlier try.
          if (this.view.error === RETRYING_MESSAGE) this.set({ error: undefined });
          return undefined;
        }
        this.set({ blocked: result.blocked === 'library-mismatch', error: noticeAfter(result) });
        // Of a library that is only listed here; which one follows it is in the session.
        removed = !!result.needsResync && !this.view.included;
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
        if (changed || removed) {
          await this.followSession();
          // Still the same student, signed in again in another tab: the next pass sends the rest.
          if (changed && this.engine === engine) this.set({ error: RETRYING_MESSAGE });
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
    const { engine } = this;
    if (!engine) return;
    let session: SessionInfo | undefined;
    try {
      session = await this.api.restoreSession();
    } catch {
      return;
    }
    await this.follow(session, engine);
  }

  /** Resolves true when `session` is still that of the account `engine` belongs to. */
  private async follow(session: SessionInfo | undefined, engine: SyncEngine) {
    // The student signed out here while it was asked for.
    if (this.engine !== engine) return false;
    if (session && session.account === this.account) return this.renew(session, engine);
    await this.show(session);
    return false;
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
    const engine = this.requireEngine();
    const { exportCloudVault } = await import('./export');
    const epoch = await this.currentEpoch(engine);
    const accountChanged = () => new Error('Your account changed. Start the export again.');
    if (epoch === undefined) throw accountChanged();
    return exportCloudVault({
      api: this.api.forAccount(this.account!),
      epoch,
      vault: await engine.sealedReader(),
      assertAccount: () => {
        if (this.engine !== engine) throw accountChanged();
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
    await this.refresh();
    if (!paused) await this.nextPass();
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
  async prepareEncryption() {
    const engine = this.requireEngine();
    const epoch = await this.currentEpoch(engine);
    return this.onAccount(() => engine.prepareEncryption(epoch));
  }

  /** False once a recovery code on the screen can no longer be the one for this library. */
  async isPrepared(code: string) {
    return !!(await this.engine?.isPrepared(code));
  }

  /** `shown` is the recovery code the student wrote down; no other one is used. */
  async turnOnEncryption(shown?: string) {
    const engine = this.requireEngine();
    await this.onAccount(() => engine.turnOnEncryption(undefined, shown));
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
    const { epoch: shown } = this.view;
    const epoch = await this.currentEpoch(engine);
    if (epoch === undefined) return;
    // Never one that the student has set up since, in another tab.
    if (epoch !== shown) throw new Error('This cloud library was already removed.');
    const { vault } = await this.onAccount(() => engine.removeCloudLibrary());
    // The next library is a new one, and is not encrypted.
    this.session = { ...this.session, vault, e2ee: undefined };
    this.set({ error: undefined });
    await this.refresh();
  }

  /** After the cloud library was removed elsewhere: forget old cloud state, opted out. */
  async startAgain() {
    const engine = this.requireEngine();
    const session = await this.api.restoreSession();
    // When the session ended, or another tab signed in as someone else, that shows; nothing is reset.
    if (!(await this.follow(session, engine))) return;
    await engine.startAgain(session!.vault.epoch);
    await this.refresh();
  }

  /** `removeLocalCopies` also deletes this account's sync state and offline copies here. */
  async signOut(removeLocalCopies = false) {
    const { account, state } = this;
    const { preferences } = this.services;
    // First, so that a sync that ends meanwhile, or another tab's sign-in, changes nothing here.
    this.detach();
    await preferences.set(ACTIVATED_KEY, false);
    await preferences.set(LAST_ACCOUNT_KEY, undefined);
    // Recorded first, so a closed tab or failed request never leaves the session restorable.
    await preferences.set(SIGN_OUT_PENDING_KEY, true);
    // Begun before the request: the student can close the tab before a slow server answers.
    const removal = removeLocalCopies ? state?.destroy() : undefined;
    removal?.catch(() => undefined); // Reported below.
    const code = await this.endSession(account);
    // No session left on the server is a finished sign-out too, and so is a browser whose
    // session another tab already replaced with a different account's: this account's
    // session is gone, and the other account's is not this tab's to end.
    const ended = !code || code === 'UNAUTHENTICATED' || code === 'ACCOUNT_CHANGED';
    if (ended) await preferences.set(SIGN_OUT_PENDING_KEY, false);
    // It goes on in every tab.
    if (code === 'ACCOUNT_CHANGED') await this.chooseAutoSync();
    try {
      await removal;
    } catch (cause) {
      throw new Error(
        "This account's sync data could not be removed from this device. Sign in and sign out again to remove it.",
        { cause },
      );
    } finally {
      this.leave({
        status: 'local-only',
        signOutPending: !ended,
        error: ended
          ? undefined
          : removeLocalCopies
            ? SIGN_OUT_PENDING_REMOVED_MESSAGE
            : SIGN_OUT_PENDING_MESSAGE,
      });
    }
  }

  /** Ends the account's session on the server. Resolves with the reason when that fails. */
  private async endSession(account?: string) {
    const api = account ? this.api.forAccount(account) : this.api;
    try {
      try {
        await api.signOut();
      } catch (cause) {
        if (!(cause instanceof ApiFailure) || cause.code !== 'FORBIDDEN') throw cause;
        // The student signed in again in another tab. Asking for that session gives its CSRF token.
        await this.api.restoreSession();
        await api.signOut();
      }
    } catch (cause) {
      return cause instanceof ApiFailure ? cause.code : 'NO_ANSWER';
    }
    return undefined;
  }

  dispose() {
    if (typeof window !== 'undefined') window.removeEventListener('hashchange', this.arriveAgain);
    clearInterval(this.timer);
    this.detach();
    this.listeners.clear();
  }

  /** Syncs soon after a change on the device. */
  private watchLibrary() {
    this.unsubscribeLibrary = this.services.subscribeLibrary(
      () => {
        clearTimeout(this.debounce);
        this.debounce = setTimeout(this.lookNow, 800);
      },
      () => undefined,
    );
  }

  /** Whether passes have anything to do: a WhatsApp vault is listed before it is included. */
  private syncs() {
    const { included, paused, needsResync } = this.view;
    return included ? !paused && !needsResync : this.session?.kind === 'whatsapp';
  }

  /** What fails here is tried again the next time. */
  private lookNow = () => this.look().catch(() => undefined);

  /**
   * What happens on schedule, and soon after a change here. This tab follows what the student did
   * in another one: that is in what the tabs share, and the server is asked only about a
   * difference.
   */
  private async look() {
    const { visit } = this;
    const { preferences } = this.services;
    const last = () => preferences.get<{ account: string }>(LAST_ACCOUNT_KEY);
    const activated = await preferences.get<boolean>(ACTIVATED_KEY);
    if (this.visit !== visit) return;
    // Signed out, or Local only was chosen. That counts for the whole browser, also while the
    // server cannot be reached to end the session.
    if (!activated) {
      if (this.view.status !== 'local-only') this.leave({ status: 'local-only' });
      return;
    }
    // Still asking, on a slow connection.
    if (this.asking) return;
    if (this.view.status !== 'signed-in') {
      // Auto-sync was set up or signed in to in another tab, or the service may be back.
      const waits = this.view.status === 'signed-out' && !(await last());
      if (!waits && this.visit === visit) await this.begin(true);
      return;
    }
    await (this.syncs() ? this.syncNow() : this.refresh());
    if ((await last())?.account !== this.account) await this.followSession();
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

  private detach() {
    delete (this.services.engine as CloudSearchHook).extraSegments;
    clearTimeout(this.debounce);
    this.unsubscribeLibrary?.();
    this.unsubscribeLibrary = undefined;
    this.state?.close();
    this.visit++;
    this.account = undefined;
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
      // Before this device's first pass, the session says whether the library is encrypted. That
      // is about the library of its epoch, not about the one that follows when it is removed. It
      // stays encrypted, also when another tab removes what is saved here and signs in again.
      const { session } = this;
      if (session && session.vault.epoch === snapshot.epoch) {
        session.e2ee ??= snapshot.e2ee;
        if (session.e2ee && !encryption.on) encryption = { on: true, unlocked: false };
      }
      const live = snapshot.mappings.filter((m) => m.state !== 'deleted');
      const mapped = new Set(live.map((m) => m.globalId));
      this.set({
        epoch: snapshot.epoch,
        included: snapshot.included,
        paused: !!snapshot.paused,
        // Nothing is tried again until the student resumes, here or in another tab.
        ...(snapshot.paused && { error: undefined }),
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

/** What the student is told after a pass, if anything. One that was ended has nothing to say. */
function noticeAfter(result: SyncResult) {
  if (result.paused || result.needsResync || result.libraryChanged) return undefined;
  if (result.quotaExceeded)
    return 'Your cloud library is full. New items wait on this device until you delete something from the cloud library.';
  return result.failed > (result.refused ?? 0) ? RETRYING_MESSAGE : undefined;
}

/** What a finished Sync now pass did, or undefined when the view already explains a problem. */
export function syncSummary(result: SyncResult | undefined) {
  if (!result || result.failed || result.quotaExceeded || result.blocked) return undefined;
  if (result.paused || result.needsResync || result.libraryChanged) return undefined;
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
