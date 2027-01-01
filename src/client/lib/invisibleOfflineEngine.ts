import { M2ApiClient, M2ApiClientError } from '../../shared/api/client.ts';
import {
  listQueuedChatMessages,
  removeQueuedChatMessage,
} from './alphaOfflineQueue.ts';
import {
  getDefaultCollectOfflineStore,
  type CollectOfflineStorageBackend,
} from './collectOfflineStore.ts';
import {
  checkAndDownloadFormUpdates,
  getNextPendingRetryDelayMs,
  recoverInterruptedSyncOperations,
  type SyncQueueBatchResult,
} from './collectSyncEngine.ts';

const FORM_REFRESH_MIN_INTERVAL_MS = 15 * 60 * 1000;
const MIN_RETRY_TIMER_MS = 1_500;
const MAX_RETRY_TIMER_MS = 5 * 60 * 1000;
const BACKGROUND_SYNC_TAG = 'm2-background-sync';

/**
 * Distinguishes true connectivity/transport failures from authoritative HTTP
 * responses (401/403/409/422/5xx) so offline fallback never masks auth errors.
 */
export function isNetworkOfflineError(err: unknown): boolean {
  if (err instanceof M2ApiClientError) {
    return false;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('network request failed') ||
      msg.includes('load failed') ||
      msg.includes('err_internet_disconnected')
    );
  }
  return false;
}

/**
 * Silently drains queued offline chat messages when online.
 * Preserves clientMessageId for server-side idempotency and only deletes each
 * queued item after server acknowledgement.
 */
export async function runSilentChatQueueFlush(input: {
  apiClient: M2ApiClient;
  userId: string;
}): Promise<{ sent: number; remaining: number; abortedByAuthExpiry: boolean }> {
  if (!input.userId) {
    return { sent: 0, remaining: 0, abortedByAuthExpiry: false };
  }
  const pending = listQueuedChatMessages(input.userId);
  if (pending.length === 0) {
    return { sent: 0, remaining: 0, abortedByAuthExpiry: false };
  }

  let sent = 0;
  let abortedByAuthExpiry = false;

  for (const item of pending) {
    try {
      await input.apiClient.post(
        `/alpha/chat/conversations/${encodeURIComponent(item.conversationId)}/messages`,
        {
          clientMessageId: item.clientMessageId,
          messageType: 'text',
          body: item.body,
        },
      );
      removeQueuedChatMessage(input.userId, item.clientMessageId);
      sent += 1;
    } catch (err) {
      if (err instanceof M2ApiClientError && err.status === 401) {
        abortedByAuthExpiry = true;
      }
      // Keep this and subsequent items queued for the next safe opportunity
      break;
    }
  }

  const remaining = listQueuedChatMessages(input.userId).length;
  return { sent, remaining, abortedByAuthExpiry };
}

/**
 * Quietly refreshes cached Collect form versions in the background (throttled)
 * without touching pinned active drafts or interrupting the user.
 */
export async function runSilentFormCacheRefresh(input: {
  apiClient: M2ApiClient;
  store?: CollectOfflineStorageBackend;
  organizationId: string;
  userId?: string;
  minIntervalMs?: number;
}): Promise<{ checked: boolean; downloadedCount: number }> {
  const store = input.store ?? getDefaultCollectOfflineStore();
  const minIntervalMs = input.minIntervalMs ?? FORM_REFRESH_MIN_INTERVAL_MS;

  try {
    const lastCheckIso = await store.getSyncMeta(
      `lastUpdateCheck:${input.organizationId}`,
    );
    if (lastCheckIso) {
      const elapsed = Date.now() - new Date(lastCheckIso).getTime();
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < minIntervalMs) {
        return { checked: false, downloadedCount: 0 };
      }
    }

    const result = await checkAndDownloadFormUpdates({
      apiClient: input.apiClient,
      store,
      organizationId: input.organizationId,
      userId: input.userId,
    });
    return { checked: true, downloadedCount: result.downloadedCount };
  } catch {
    return { checked: false, downloadedCount: 0 };
  }
}

async function registerOsBackgroundSyncIfSupported(): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const syncManager = (
      reg as
        | (ServiceWorkerRegistration & {
            sync?: { register: (tag: string) => Promise<void> };
          })
        | undefined
    )?.sync;
    if (syncManager && typeof syncManager.register === 'function') {
      await syncManager.register(BACKGROUND_SYNC_TAG);
    }
  } catch {
    // Unsupported browser/OS or permission denied — lifecycle fallback handles sync
  }
}

export interface InvisibleOfflineEngineConfig {
  readonly apiClient: M2ApiClient;
  readonly store?: CollectOfflineStorageBackend;
  readonly organizationId: string;
  readonly userId: string;
  readonly isOnline: () => boolean;
  readonly drainCollectQueue: (options: {
    includeFailed: boolean;
    respectBackoff: boolean;
  }) => Promise<SyncQueueBatchResult | null>;
  readonly onCycleComplete?: () => void | Promise<void>;
}

export interface InvisibleOfflineEngineHandle {
  readonly triggerNow: () => Promise<void>;
  readonly stop: () => void;
}

/**
 * Starts the single silent, event-driven Offline-First background engine.
 * - Zero UI exposure and zero blind repeating polling intervals.
 * - Driven by connectivity, tab visibility, focus, bfcache restore, and queue events.
 * - Schedules at most ONE one-shot retry timer when pending backoff items exist.
 * - Recovers interrupted SYNCING drafts safely across restarts.
 */
export function startInvisibleOfflineEngine(
  config: InvisibleOfflineEngineConfig,
): InvisibleOfflineEngineHandle {
  const store = config.store ?? getDefaultCollectOfflineStore();
  let stopped = false;
  let running = false;
  let pendingRerun = false;
  let retryTimerId: number | null = null;
  let debounceTimerId: number | null = null;

  const clearTimers = () => {
    if (typeof window === 'undefined') return;
    if (retryTimerId !== null) {
      window.clearTimeout(retryTimerId);
      retryTimerId = null;
    }
    if (debounceTimerId !== null) {
      window.clearTimeout(debounceTimerId);
      debounceTimerId = null;
    }
  };

  const scheduleNextRetryIfNeeded = async () => {
    if (stopped || typeof window === 'undefined') return;
    if (retryTimerId !== null) {
      window.clearTimeout(retryTimerId);
      retryTimerId = null;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      return;
    }
    if (!config.isOnline()) {
      void registerOsBackgroundSyncIfSupported();
      return;
    }

    try {
      const delay = await getNextPendingRetryDelayMs({
        store,
        organizationId: config.organizationId,
        userId: config.userId,
      });
      if (delay === null || stopped) {
        return;
      }
      const boundedDelay = Math.min(
        MAX_RETRY_TIMER_MS,
        Math.max(MIN_RETRY_TIMER_MS, delay),
      );
      retryTimerId = window.setTimeout(() => {
        retryTimerId = null;
        void runCycle();
      }, boundedDelay);
    } catch {
      // Ignore storage access errors in restricted browsing contexts
    }
  };

  const runCycle = async (): Promise<void> => {
    if (stopped) return;
    if (running) {
      pendingRerun = true;
      return;
    }
    running = true;

    try {
      // Always recover interrupted SYNCING records even if offline so queue state stays accurate
      await recoverInterruptedSyncOperations({
        store,
        organizationId: config.organizationId,
        userId: config.userId,
      }).catch(() => 0);

      if (!config.isOnline()) {
        void registerOsBackgroundSyncIfSupported();
        return;
      }

      const batchResult = await config
        .drainCollectQueue({
          includeFailed: true,
          respectBackoff: true,
        })
        .catch(() => null);

      if (batchResult?.abortedByAuthExpiry) {
        return;
      }

      const chatResult = await runSilentChatQueueFlush({
        apiClient: config.apiClient,
        userId: config.userId,
      }).catch(() => ({ sent: 0, remaining: 0, abortedByAuthExpiry: false }));

      if (chatResult.abortedByAuthExpiry) {
        return;
      }

      await runSilentFormCacheRefresh({
        apiClient: config.apiClient,
        store,
        organizationId: config.organizationId,
        userId: config.userId,
      });

      if (config.onCycleComplete) {
        await Promise.resolve(config.onCycleComplete()).catch(() => undefined);
      }

      if (chatResult.remaining > 0) {
        void registerOsBackgroundSyncIfSupported();
      }
    } finally {
      running = false;
      if (!stopped) {
        if (pendingRerun) {
          pendingRerun = false;
          void runCycle();
        } else {
          await scheduleNextRetryIfNeeded();
        }
      }
    }
  };

  const scheduleDebouncedCycle = (delayMs = 350) => {
    if (stopped || typeof window === 'undefined') return;
    if (debounceTimerId !== null) {
      window.clearTimeout(debounceTimerId);
    }
    debounceTimerId = window.setTimeout(() => {
      debounceTimerId = null;
      void runCycle();
    }, delayMs);
  };

  const handleOnline = () => scheduleDebouncedCycle(250);
  const handleVisibility = () => {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      clearTimers();
    } else if (config.isOnline()) {
      scheduleDebouncedCycle(300);
    }
  };
  const handleFocusOrShow = () => {
    if (config.isOnline()) {
      scheduleDebouncedCycle(400);
    }
  };
  const handleQueueUpdated = () => {
    if (config.isOnline()) {
      scheduleDebouncedCycle(500);
    } else {
      void registerOsBackgroundSyncIfSupported();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocusOrShow);
    window.addEventListener('pageshow', handleFocusOrShow);
    window.addEventListener('m2-offline-queue-updated', handleQueueUpdated);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  // Initial silent startup pass (non-blocking)
  scheduleDebouncedCycle(150);

  return {
    triggerNow: () => runCycle(),
    stop: () => {
      stopped = true;
      clearTimers();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('focus', handleFocusOrShow);
        window.removeEventListener('pageshow', handleFocusOrShow);
        window.removeEventListener(
          'm2-offline-queue-updated',
          handleQueueUpdated,
        );
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    },
  };
}
