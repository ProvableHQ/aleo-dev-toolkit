import { Network } from '@provablehq/aleo-types';
import { WalletDecryptPermission } from '@provablehq/aleo-wallet-standard';
import { buildWakeUrl, linkParams } from './relay/linkForm';
import type { SessionStorageLike } from './relay/transport';
import type { ShieldConnectOptions } from './types';

/**
 * What a completed relay `connect` resolved to, kept so a page reload can
 * restore it without asking the wallet again.
 *
 * The transport already persists the channel and keys, which is enough to
 * resume the session but not to answer `connect`: that still needed a round
 * trip, and after a reload the Shield app is in the background with nobody to
 * answer it. The page sat on "connecting" until the request timed out.
 */
interface RestorableConnection {
  /** The relay channel this was answered on — a record for any other is stale. */
  channelId: string;
  address: string;
  /** The connect params it answered; a connect asking for anything else goes to the wallet. */
  grant: string;
  /** When the wallet approved the pairing. Sessions do not outlive the wallet's TTL. */
  pairedAt: number;
}

const STORAGE_KEY = 'shield:remote-connection';

/**
 * The Shield app forgets a relay session 12 hours after pairing, and traffic
 * does not extend it. Stop restoring a little before that, so a restored
 * session is never one the wallet has already dropped — its requests would go
 * unanswered until they time out.
 */
export const REMOTE_SESSION_TTL_MS = 12 * 60 * 60 * 1000 - 10 * 60 * 1000;

/**
 * Everything the wallet authorizes on a connect, serialized deterministically.
 * `dapp` is left out: it is display metadata the wallet never enforces, and
 * `sameDevice` in it is stamped per page. Any other difference — a narrower
 * `readAddress`, a broader `recordAccess` — has to reach the wallet.
 */
export function grantKey(
  network: Network,
  decryptPermission: WalletDecryptPermission,
  programs: string[],
  options?: ShieldConnectOptions,
): string {
  const grantOptions = { ...options };
  delete grantOptions.dapp;
  return stableStringify([network, decryptPermission, [...programs].sort(), grantOptions]);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : entry,
  );
}

export function loadRestorableConnection(
  storage: SessionStorageLike,
): RestorableConnection | undefined {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const record = JSON.parse(raw) as Partial<RestorableConnection>;
    if (
      typeof record.channelId !== 'string' ||
      typeof record.address !== 'string' ||
      typeof record.grant !== 'string' ||
      typeof record.pairedAt !== 'number'
    ) {
      return undefined;
    }
    return record as RestorableConnection;
  } catch {
    return undefined;
  }
}

export function saveRestorableConnection(
  storage: SessionStorageLike,
  record: RestorableConnection,
): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Best effort: without the record a reload asks the wallet, as it always did.
  }
}

export function clearRestorableConnection(storage: SessionStorageLike): void {
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clean up if storage is unavailable.
  }
}

export function isExpired(record: RestorableConnection, now = Date.now()): boolean {
  return now - record.pairedAt >= REMOTE_SESSION_TTL_MS;
}

/** The relay channel a connect URL pairs on, read by the link-form rule the relay protocol owns. */
export function channelIdOf(connectUrl: string): string | undefined {
  try {
    return linkParams(new URL(connectUrl)).get('channelId') ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The link that brings the Shield app to the foreground for an existing
 * session: `shield://wake?channelId=…`, or `https://connect.shield.app/wake#channelId=…`
 * on a verified-link base. Undefined when the base has no wake route.
 */
export const wakeUrlFor = buildWakeUrl;

/**
 * Whether the wallet shows an approval for this request, and so has to be in
 * front of the user to answer it. Mirrors the Shield app's dispatch: reads it
 * answers silently stay on the channel, and are picked up the next time the
 * app is open.
 */
export function needsApproval(
  method: string,
  params: unknown[],
  decryptPermission: WalletDecryptPermission | undefined,
): boolean {
  switch (method) {
    case 'signMessage':
    case 'executeTransaction':
    case 'executeDeployment':
    case 'switchNetwork':
      return true;
    // Either call can open Address Encoding Allowance on first use or after
    // the allowance runs out. The dapp cannot tell, so always wake the app.
    case 'requestAddressEncoding':
    case 'prepareShieldedUsdcxMint':
      return true;
    case 'decrypt':
      return decryptPermission === WalletDecryptPermission.UponRequest;
    case 'requestRecords':
      return params[1] === true && decryptPermission === WalletDecryptPermission.UponRequest;
    // Asks only when it would share a private balance, which the dapp can't
    // tell from here; waking for nothing beats a sheet nobody sees.
    case 'getBalances':
      return decryptPermission === WalletDecryptPermission.UponRequest;
    default:
      return false;
  }
}

/** The wallet binds relay sessions to the origin declared at pairing. */
export function relayStorage(origin?: string): SessionStorageLike {
  const scopedKey = (key: string) => (origin === undefined ? key : `${key}:${origin}`);
  return {
    getItem: key => withBrowserStorage(storage => storage.getItem(scopedKey(key))) ?? null,
    setItem: (key, value) => {
      const target = scopedKey(key);
      withBrowserStorage(storage => {
        try {
          storage.setItem(target, value);
        } catch {
          // A failed write must not leave stale relay sequence numbers to restore.
          storage.removeItem(target);
        }
      });
    },
    removeItem: key => withBrowserStorage(storage => storage.removeItem(scopedKey(key))),
  };
}

function withBrowserStorage<T>(operation: (storage: Storage) => T): T | undefined {
  try {
    const storage = globalThis.localStorage;
    return storage && operation(storage);
  } catch {
    // Some WebViews deny access to persistent storage.
    return undefined;
  }
}
