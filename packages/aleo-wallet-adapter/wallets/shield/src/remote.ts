import {
  AddressEncoding,
  AddressEncodingRequest,
  BalancesResult,
  GetBalancesParams,
  Network,
  PreparedShieldedUsdcxMint,
  PrepareShieldedUsdcxMintRequest,
  TransactionOptions,
  TransactionStatusResponse,
  TxHistoryResult,
} from '@provablehq/aleo-types';
import {
  AleoDeployment,
  EventEmitter,
  WalletDecryptPermission,
} from '@provablehq/aleo-wallet-standard';
import {
  WalletConnectionCancelledError,
  WalletConnectionError,
} from '@provablehq/aleo-wallet-adapter-core';
import {
  ShieldConnectOptions,
  ShieldRemoteTransportLike,
  ShieldWallet,
  ShieldWalletEvents,
} from './types';
import { isMobileUserAgent } from './isMobileUserAgent';
import type { SessionStorageLike } from './relay/transport';
import { relayOriginOverride, type ResolvedShieldRemoteConfig } from './remoteDefaults';
import {
  channelIdOf,
  clearRestorableConnection,
  grantKey,
  isExpired,
  loadRestorableConnection,
  needsApproval,
  relayStorage,
  saveRestorableConnection,
  wakeUrlFor,
} from './remoteSession';

/**
 * This module is imported lazily (dynamic `import('./remote')` in the
 * adapter) so dapps that pass `remote: false` load none of it.
 */

const DEFAULT_PAIRING_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Opening the relay channel is a machine-to-machine step — generous for a
 * slow network, but nothing like the human-scale pairing wait that follows.
 */
const DEFAULT_CHANNEL_TIMEOUT_MS = 20 * 1000;

/** How long disconnect() gives its notice to reach the relay before closing the socket. */
const DISCONNECT_NOTICE_GRACE_MS = 1500;

/**
 * Remote implementation of the `ShieldWallet` surface over the Shield relay
 * (deeplink + end-to-end-encrypted Centrifugo channel — see
 * ProvableHQ/shield-relay). Method names, params, and response shapes mirror
 * the injected `window.shield` provider one-for-one, which is what lets the
 * adapter treat this object exactly like the injected provider.
 */
export class RemoteShieldWallet extends EventEmitter<ShieldWalletEvents> implements ShieldWallet {
  publicKey?: string;

  private transport?: ShieldRemoteTransportLike;
  private readonly origin?: string;
  private readonly storage: SessionStorageLike;

  /** The paired relay channel, read off the connect URL. Addresses the wake link. */
  private channelId?: string;

  /** The permission this session was granted — decides which requests need the app in front. */
  private decryptPermission?: WalletDecryptPermission;

  /**
   * Rejects the connect that is currently waiting on the user, if any.
   *
   * `waitForWallet()` resolves when a peer joins and otherwise runs out the
   * pairing timeout — minutes. Dropping the transport underneath it does not
   * settle it, so without this a cancelled connect stays pending and its
   * caller stays "connecting", refusing every connect after it.
   */
  private abandonPairing?: (reason: Error) => void;

  constructor(private readonly config: ResolvedShieldRemoteConfig) {
    super();
    this.origin = relayOriginOverride(config.origin);
    this.storage = relayStorage(this.origin);
  }

  async connect(
    network: Network,
    decryptPermission: WalletDecryptPermission,
    programs?: string[],
    options?: ShieldConnectOptions,
  ): Promise<{ address: string }> {
    // A failed pairing/connect must not leave a live relay session behind —
    // this wallet cleans up after itself so callers never have to.
    try {
      // The wallet has already forgotten an expired session, so resuming it
      // would pair with nobody. Drop it and pair afresh.
      const previous = loadRestorableConnection(this.storage);
      if (previous && isExpired(previous)) {
        await this.loadTransport();
        this.teardown();
      }

      const transport = await this.loadTransport();
      // Stamp sameDevice here, not in the adapter's display-metadata merge:
      // it is a relay-session fact (where this page is), and the injected
      // provider must not grow a field it has no use for. Always a boolean
      // so the wallet can tell "desktop" from an older adapter that omitted it.
      const connectOptions = withSameDevice(options, isMobileUserAgent());
      const connectParams = [network, decryptPermission, programs ?? [], connectOptions];
      const grant = grantKey(network, decryptPermission, programs ?? [], options);

      // A reload of a page that already connected is answered from the
      // record below, so the grant is withheld: handing it over would ask an
      // app that is in the background a question nobody waits for.
      const restorable = loadRestorableConnection(this.storage);
      const mayRestore = restorable?.grant === grant && !isExpired(restorable);

      // The transport decides whether the grant rides in the link (a fresh
      // same-device pairing, where firing the deeplink suspends this page) or
      // goes over the channel once the wallet joins. `connected` answers it
      // either way.
      const { url, resumed, connected } = await withTimeout(
        transport.connect(mayRestore ? undefined : connectParams),
        this.config.channelTimeoutMs ?? DEFAULT_CHANNEL_TIMEOUT_MS,
        'could not reach the Shield relay — check remote.relayUrl and your connection',
      );
      this.channelId = channelIdOf(url);
      this.decryptPermission = decryptPermission;

      if (
        mayRestore &&
        resumed &&
        transport.connected &&
        restorable?.channelId === this.channelId
      ) {
        this.publicKey = restorable.address;
        return { address: this.publicKey };
      }

      if (!transport.connected) {
        // Not paired yet — surface the connect URL. The callback is additive
        // (QR rendering, UI state); the mobile deeplink still fires unless
        // explicitly opted out, so setting onConnectUrl never changes
        // same-device behavior.
        this.config.onConnectUrl?.(url, { resumed, sameDevice: isMobileUserAgent() });
        if (isMobileUserAgent()) {
          if (this.config.fireDeeplink !== false) {
            window.location.href = url;
          }
        } else if (!this.config.onConnectUrl) {
          // Only reachable when this wallet is driven directly. Going through
          // ShieldWalletAdapter always sets `onConnectUrl`, and that wrapper
          // carries the equivalent guard for the event channel.
          throw new WalletConnectionError(
            'Shield remote connect on a non-mobile browser requires remote.onConnectUrl ' +
              'to present the connect URL (e.g. render it as a QR code for the phone).',
          );
        }
      }

      // Raced against cancellation from here on: everything below waits on a
      // human, and teardown() has to be able to end that wait.
      const cancelled = new Promise<never>((_, reject) => {
        this.abandonPairing = reject;
      });

      await Promise.race([this.waitForPairing(transport), cancelled]);

      // `connected` is absent when the grant was withheld for a restore that
      // did not pan out, or from a transport override that predates it; the
      // request then goes over the channel.
      const result = (await Promise.race([
        connected ?? transport.request<{ address?: string }>('connect', connectParams),
        cancelled,
      ])) as { address?: string } | undefined;
      this.publicKey = result?.address ?? '';
      this.rememberConnection(resumed, grant);
      return { address: this.publicKey };
    } catch (error) {
      this.teardown();
      throw error;
    } finally {
      this.abandonPairing = undefined;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.transport) return;
    // Best-effort notify: the session teardown below is what matters.
    //
    // Only worth sending when a peer actually joined. Cancelling a pairing
    // that never completed leaves nobody to answer, and the request would
    // sit for the full request timeout (5 minutes by default) before
    // anything was torn down — so the abandoned session would stay live
    // exactly as long as it takes for someone else to scan the URL.
    //
    // Not waited on for its answer either. The Shield app is usually in the
    // background when a page disconnects, so the reply would not come until
    // the user next opened it, and the page sat "connected" until the request
    // timed out. The relay keeps the notice in channel history, so the
    // wallet still ends the session when it comes back; the short wait only
    // lets the publish leave before the socket closes.
    if (this.transport.connected) {
      await Promise.race([
        this.transport.request('disconnect', []).catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, DISCONNECT_NOTICE_GRACE_MS)),
      ]);
    }
    this.teardown();
  }

  async signMessage(message: Uint8Array): Promise<Uint8Array> {
    // Bytes travel as plain arrays over the JSON wire (same as the in-app
    // browser bridge); the injected provider surface uses Uint8Array.
    const signature = await this.request<number[]>('signMessage', [Array.from(message)]);
    return new Uint8Array(signature);
  }

  async decrypt(cipherText: string): Promise<string> {
    return this.request('decrypt', [cipherText]);
  }

  async executeTransaction(
    transactionOptions: TransactionOptions & { network: Network },
  ): Promise<{ transactionId?: string }> {
    return this.request('executeTransaction', [transactionOptions]);
  }

  async transactionStatus(transactionId: string): Promise<TransactionStatusResponse> {
    return this.request('transactionStatus', [transactionId]);
  }

  async switchNetwork(network: Network): Promise<void> {
    await this.request('switchNetwork', [network]);
  }

  async requestRecords(program: string, includePlaintext?: boolean): Promise<unknown[]> {
    return this.request('requestRecords', [program, includePlaintext]);
  }

  async executeDeployment(
    deployment: AleoDeployment & { network: Network },
  ): Promise<{ transactionId: string }> {
    return this.request('executeDeployment', [deployment]);
  }

  async transitionViewKeys(transactionId: string): Promise<string[]> {
    return this.request('transitionViewKeys', [transactionId]);
  }

  async requestAddressEncoding(request: AddressEncodingRequest): Promise<AddressEncoding> {
    return this.request('requestAddressEncoding', [request]);
  }

  async prepareShieldedUsdcxMint(
    request: PrepareShieldedUsdcxMintRequest,
  ): Promise<PreparedShieldedUsdcxMint> {
    return this.request('prepareShieldedUsdcxMint', [request]);
  }

  async requestTransactionHistory(program: string): Promise<TxHistoryResult> {
    return this.request('requestTransactionHistory', [program]);
  }

  /** A wallet without it answers 4200, which the adapter reports as the feature missing. */
  async getBalances(params?: GetBalancesParams): Promise<BalancesResult> {
    return this.request('getBalances', params === undefined ? [] : [params]);
  }

  /**
   * Whether the Shield app is on the relay channel right now. False while the
   * phone is locked or the app is in the background; requests sent then wait
   * until it comes back.
   */
  async isWalletPresent(): Promise<boolean> {
    if (!this.transport?.isWalletPresent) return false;
    return this.transport.isWalletPresent();
  }

  // --- internals ---

  private async request<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.transport) {
      throw new WalletConnectionError('Shield remote transport not connected — connect() first');
    }
    const response = this.transport.request<T>(method, params);
    if (needsApproval(method, params, this.decryptPermission)) this.wakeWallet();
    return response;
  }

  /**
   * Bring the Shield app to the front so it can show the approval this request
   * is waiting on. Without it the request sits on the channel while the app is
   * in the background, and nothing happens on screen.
   *
   * Same-device only: on the QR path the wallet is on another phone. Deferred
   * one task so the request is on the wire first — iOS suspends this page once
   * the app opens, and a request still queued here would not leave until the
   * user came back. Still inside the tap's user activation, which the browser
   * requires before it opens another app.
   */
  private wakeWallet(): void {
    if (!isMobileUserAgent() || this.config.fireDeeplink === false || !this.channelId) return;
    const url = wakeUrlFor(this.config.deeplinkBase, this.channelId);
    if (!url) return;
    setTimeout(() => {
      window.location.href = url;
    }, 0);
  }

  /**
   * Record this connect so a reload can restore it. A fresh pairing starts the
   * wallet's TTL now; a resumed one keeps the pairing time already recorded,
   * and one with no record is not saved, since its age is unknown and a guess
   * could outlive the wallet's copy.
   */
  private rememberConnection(resumed: boolean, grant: string): void {
    if (!this.channelId || this.publicKey === undefined) return;
    const previous = loadRestorableConnection(this.storage);
    const pairedAt = !resumed
      ? Date.now()
      : previous?.channelId === this.channelId
        ? previous.pairedAt
        : undefined;
    if (pairedAt === undefined) return;
    saveRestorableConnection(this.storage, {
      channelId: this.channelId,
      address: this.publicKey,
      grant,
      pairedAt,
    });
  }

  private async loadTransport(): Promise<ShieldRemoteTransportLike> {
    if (this.transport) return this.transport;

    // Default factory lazy-loads the bundled transport; a dapp override
    // (tests, a published client) is used as-is when `remote.transport` is set.
    const transport = await this.config.transport({
      relayUrl: this.config.relayUrl,
      deeplinkBase: this.config.deeplinkBase,
      origin: this.origin,
      storage: this.storage,
      requestTimeoutMs: this.config.requestTimeoutMs,
    });

    // Wallet-RPC event names mirror the injected provider's — forward each
    // explicitly with its own signature. Attached once per fresh transport.
    // Deliberately NOT forwarded: `walletDisconnected` (the wallet leaving
    // the relay channel) — the Shield app drops its socket whenever it
    // backgrounds and the session stays valid, so only the wallet's explicit
    // `disconnect` event ends it. See ShieldRemoteTransportEvent.
    // Either change makes the recorded connect answer stale, so the next
    // connect has to ask the wallet again.
    transport.on('networkChanged', data => {
      clearRestorableConnection(this.storage);
      this.emit('networkChanged', data as Network);
    });
    transport.on('accountChanged', () => {
      clearRestorableConnection(this.storage);
      this.emit('accountChanged');
    });
    transport.on('walletPresenceChanged', present => {
      this.emit('walletPresenceChanged', present === true);
    });
    transport.on('connectionRestored', () => this.emit('walletActive'));
    transport.on('walletActive', () => this.emit('walletActive'));
    transport.on('disconnect', () => {
      // The wallet ended the session; the transport already knows. Drop the
      // dead instance (its keys are forgotten) before telling listeners, so
      // nothing can observe the event and still reach the old session.
      this.teardown();
      this.emit('disconnect');
    });

    this.transport = transport;
    return transport;
  }

  /**
   * Local teardown: end the relay session (if any) and drop the pointers.
   * The transport's disconnect() forgets its keys — a fresh pairing needs a
   * fresh transport, so a dead instance is never kept around.
   */
  private teardown(): void {
    // End a connect still waiting on the user before the transport goes: it
    // is awaiting a pairing that can no longer happen, and nothing else will
    // ever settle it.
    this.abandonPairing?.(new WalletConnectionCancelledError('Shield pairing was cancelled'));
    this.abandonPairing = undefined;
    this.transport?.disconnect();
    this.transport = undefined;
    this.publicKey = undefined;
    this.channelId = undefined;
    this.decryptPermission = undefined;
    clearRestorableConnection(this.storage);
  }

  private async waitForPairing(transport: ShieldRemoteTransportLike): Promise<void> {
    await withTimeout(
      transport.waitForWallet(),
      this.config.pairingTimeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS,
      'timed out waiting for the Shield app to pair',
    );
  }
}

/**
 * Reject if `promise` has not settled within `timeoutMs`.
 *
 * Every await in a remote connect needs one. An unreachable relay host makes
 * the transport's channel-open hang indefinitely rather than throw, which
 * surfaces as a connect() that never settles and UI stuck on a spinner — so
 * the bound belongs on the channel open, not only on the human step after it.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new WalletConnectionError(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Relay `connect()` always carries `dapp.sameDevice`. The dapp does not set
 * it — this page's user agent is the source, the same check that decides
 * deeplink vs QR.
 */
function withSameDevice(
  options: ShieldConnectOptions | undefined,
  sameDevice: boolean,
): ShieldConnectOptions {
  return {
    ...options,
    dapp: {
      ...options?.dapp,
      sameDevice,
    },
  };
}
