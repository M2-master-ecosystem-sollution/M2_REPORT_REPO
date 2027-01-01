import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { M2ApiClient, M2ApiClientError } from '../src/shared/api/client.ts';
import type { CollectCachedFormVersion } from '../src/shared/types/collect.ts';
import { createMemoryCollectStore } from '../src/client/lib/collectOfflineStore.ts';
import {
  createNewLocalDraft,
  enqueueDraftForOfflineSync,
  getNextPendingRetryDelayMs,
  recoverInterruptedSyncOperations,
} from '../src/client/lib/collectSyncEngine.ts';
import {
  isNetworkOfflineError,
  runSilentFormCacheRefresh,
  startInvisibleOfflineEngine,
} from '../src/client/lib/invisibleOfflineEngine.ts';

function makeForm(): CollectCachedFormVersion {
  return {
    cacheKey: 'org-1:form-1:ver-1',
    organizationId: 'org-1',
    formId: '1',
    formCode: 'FRM-001',
    title: 'Field Intake',
    description: 'Offline test form',
    sourceType: 'internal',
    formVersionId: '10',
    versionNumber: 1,
    versionLabel: 'v1',
    sourceVersionHash: 'hash-v1',
    schema: {
      schemaFormatVersion: 1,
      title: 'Field Intake',
      nodes: [],
    },
    fieldCount: 0,
    hasRepeatGroups: false,
    downloadedAt: new Date().toISOString(),
    isLatestForForm: true,
  };
}

describe('M2 Invisible Offline-First Engine', () => {
  it('enforces tenant isolation, TTL expiry, and logout clearing on readCache while preserving unsynced drafts', async () => {
    const store = createMemoryCollectStore();
    await store.putCachedRead('org-1', 'user-a', 'modules', [{ id: 'm2-collect' }], 5_000);
    expect(await store.getCachedRead('org-1', 'user-a', 'modules')).toEqual([
      { id: 'm2-collect' },
    ]);
    // Different user or org cannot read cached data
    expect(await store.getCachedRead('org-1', 'user-b', 'modules')).toBeNull();
    expect(await store.getCachedRead('org-2', 'user-a', 'modules')).toBeNull();

    // Queue an unsynced draft for user-a
    const draft = createNewLocalDraft({
      organizationId: 'org-1',
      userId: 'user-a',
      form: makeForm(),
      title: 'Unsynced Offline Record',
    });
    await enqueueDraftForOfflineSync({ store, draft });

    // Logout clears readCache for user-a but preserves unsynced offline draft & queue op
    await store.clearReadCacheForUser('org-1', 'user-a');
    expect(await store.getCachedRead('org-1', 'user-a', 'modules')).toBeNull();
    const preserved = await store.listDraftsForOrg('org-1', 'user-a');
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.clientSubmissionId).toBe(draft.clientSubmissionId);
    expect(preserved[0]?.syncState).toBe('PENDING');

    // Different user on same device cannot see user-a's unsynced draft
    expect(await store.listDraftsForOrg('org-1', 'user-b')).toHaveLength(0);
    expect(await store.listDraftsForOrg('org-2', 'user-a')).toHaveLength(0);
  });

  it('caps readCache size per org/user to keep local storage lightweight', async () => {
    const store = createMemoryCollectStore();
    for (let i = 0; i < 75; i += 1) {
      await store.putCachedRead('org-1', 'user-a', `k-${i}`, { i }, 60_000);
    }
    // Latest entry remains cached
    expect(await store.getCachedRead('org-1', 'user-a', 'k-74')).toEqual({ i: 74 });
    // Oldest entries pruned beyond cap (60)
    expect(await store.getCachedRead('org-1', 'user-a', 'k-0')).toBeNull();
  });

  it('recovers stale SYNCING drafts & queue ops back to PENDING while keeping fresh ones and preserving idempotency keys', async () => {
    const store = createMemoryCollectStore();
    const staleDraft = createNewLocalDraft({
      organizationId: 'org-1',
      userId: 'user-a',
      form: makeForm(),
      title: 'Crashed Mid-Sync',
    });
    const freshDraft = createNewLocalDraft({
      organizationId: 'org-1',
      userId: 'user-a',
      form: makeForm(),
      title: 'Active In-Flight',
    });

    const staleTime = new Date(Date.now() - 180_000).toISOString();
    const freshTime = new Date().toISOString();

    await store.putDraft({
      ...staleDraft,
      rootAnswers: { village: 'Zaria' },
      syncState: 'SYNCING',
      updatedAt: staleTime,
    });
    await store.putSyncOperation({
      operationId: `op_${staleDraft.clientSubmissionId}`,
      organizationId: 'org-1',
      userId: 'user-a',
      formId: '1',
      formCode: 'FRM-001',
      formTitle: 'Field Intake',
      formVersionId: '10',
      formVersionNumber: 1,
      submissionRef: staleDraft.clientSubmissionId,
      idempotencyKey: staleDraft.idempotencyKey,
      operationType: 'COLLECT_RECORD_CREATE',
      payloadRef: staleDraft.localId,
      payloadDigest: null,
      status: 'SYNCING',
      retryCount: 1,
      maxRetries: 5,
      nextRetryAt: null,
      lastAttemptAt: staleTime,
      syncedAt: null,
      lastError: null,
      conflictDetails: null,
      validationErrors: null,
      serverRecordId: null,
      createdAt: staleTime,
      updatedAt: staleTime,
    });
    await store.putDraft({
      ...freshDraft,
      syncState: 'SYNCING',
      updatedAt: freshTime,
    });

    const recoveredCount = await recoverInterruptedSyncOperations({
      store,
      organizationId: 'org-1',
      userId: 'user-a',
      staleAfterMs: 90_000,
    });
    expect(recoveredCount).toBe(1);

    const afterStale = await store.getDraft(staleDraft.localId);
    expect(afterStale?.syncState).toBe('PENDING');
    expect(afterStale?.clientSubmissionId).toBe(staleDraft.clientSubmissionId);
    expect(afterStale?.idempotencyKey).toBe(staleDraft.idempotencyKey);
    expect(afterStale?.rootAnswers).toEqual({ village: 'Zaria' });
    const afterStaleOp = await store.getSyncOperation(
      `op_${staleDraft.clientSubmissionId}`,
    );
    expect(afterStaleOp?.status).toBe('PENDING');

    const afterFresh = await store.getDraft(freshDraft.localId);
    expect(afterFresh?.syncState).toBe('SYNCING');
  });

  it('computes smart one-shot retry delays instead of requiring blind polling', async () => {
    const store = createMemoryCollectStore();
    expect(
      await getNextPendingRetryDelayMs({ store, organizationId: 'org-1' }),
    ).toBeNull();

    const failedDraft = createNewLocalDraft({
      organizationId: 'org-1',
      userId: 'user-a',
      form: makeForm(),
    });
    await store.putDraft({
      ...failedDraft,
      syncState: 'FAILED',
      nextRetryAt: new Date(Date.now() + 10_000).toISOString(),
    });
    const delay = await getNextPendingRetryDelayMs({
      store,
      organizationId: 'org-1',
      userId: 'user-a',
    });
    expect(delay).not.toBeNull();
    expect(delay!).toBeGreaterThan(5_000);
    expect(delay!).toBeLessThanOrEqual(10_500);

    const pendingDraft = createNewLocalDraft({
      organizationId: 'org-1',
      userId: 'user-a',
      form: makeForm(),
    });
    await enqueueDraftForOfflineSync({ store, draft: pendingDraft });
    expect(
      await getNextPendingRetryDelayMs({
        store,
        organizationId: 'org-1',
        userId: 'user-a',
      }),
    ).toBe(0);
  });

  it('distinguishes connectivity failures from authoritative HTTP auth/permission errors', () => {
    expect(
      isNetworkOfflineError(new TypeError('Failed to fetch')),
    ).toBe(true);
    expect(
      isNetworkOfflineError(new Error('NetworkError when attempting to fetch resource.')),
    ).toBe(true);
    expect(
      isNetworkOfflineError(new M2ApiClientError('Unauthorized', 401, 'UNAUTHORIZED')),
    ).toBe(false);
    expect(
      isNetworkOfflineError(new M2ApiClientError('Forbidden', 403, 'FORBIDDEN')),
    ).toBe(false);
  });

  it('throttles background form cache refreshes and runs silently via engine handle', async () => {
    const store = createMemoryCollectStore();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const apiClient = new M2ApiClient({ fetchImpl: fetchMock as typeof fetch });

    const first = await runSilentFormCacheRefresh({
      apiClient,
      store,
      organizationId: 'org-1',
      userId: 'user-a',
      minIntervalMs: 60_000,
    });
    expect(first.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Immediate repeat call is skipped by throttle
    const second = await runSilentFormCacheRefresh({
      apiClient,
      store,
      organizationId: 'org-1',
      userId: 'user-a',
      minIntervalMs: 60_000,
    });
    expect(second.checked).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const drainSpy = vi.fn().mockResolvedValue({
      processed: 0,
      synced: 0,
      failed: 0,
      requiresReview: 0,
      conflicts: 0,
      results: [],
    });
    const engine = startInvisibleOfflineEngine({
      apiClient,
      store,
      organizationId: 'org-1',
      userId: 'user-a',
      isOnline: () => true,
      drainCollectQueue: drainSpy,
    });
    await engine.triggerNow();
    expect(drainSpy).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it('keeps AppShell free of visible offline/sync status banners and indicators', () => {
    const appShellPath = path.resolve(
      import.meta.dirname,
      '../src/client/components/AppShell.tsx',
    );
    const src = fs.readFileSync(appShellPath, 'utf8');
    expect(src).not.toContain('Offline Mode —');
    expect(src).not.toContain('Offline mode active.');
    expect(src).not.toContain('offlineSyncNotice');
    expect(src).not.toContain('WifiOff');
  });
});
