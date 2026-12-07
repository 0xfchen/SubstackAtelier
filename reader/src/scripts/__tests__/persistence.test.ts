import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPendingOperations,
  PersistenceController,
  type ApiFetchResult,
  type ApiMutationResult,
  type PendingOperation,
  type PersistenceApiAdapter,
  type PersistenceEventTarget,
  type PersistenceLockManager,
  type PersistenceStatus,
  type PersistenceStorageAdapter,
} from '../persistence';

interface SampleItem {
  id: string;
  label: string;
  updatedAt?: string;
}

class FakeBrowserStorage implements PersistenceStorageAdapter {
  private readonly data = new Map<string, string>();
  public throwOnSet = false;
  public throwOnGet = false;

  getItem(key: string): string | null {
    if (this.throwOnGet) {
      throw new Error('SecurityError: storage read blocked');
    }
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) {
      throw new Error('QuotaExceededError: storage write blocked');
    }
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  seedJson(key: string, value: unknown): void {
    this.data.set(key, JSON.stringify(value));
  }

  readJson<T>(key: string): T | null {
    const raw = this.data.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }
}

class FakeLockManager implements PersistenceLockManager {
  private readonly tasks = new Map<string, Promise<void>>();

  request(name: string, task: () => Promise<void>): Promise<void> {
    const previousTask = this.tasks.get(name);
    const execution = previousTask ? previousTask.then(task) : task();
    const settledExecution = execution.then(
      () => undefined,
      () => undefined
    );
    this.tasks.set(name, settledExecution);
    void settledExecution.then(() => {
      if (this.tasks.get(name) === settledExecution) this.tasks.delete(name);
    });
    return execution;
  }
}

class FakeEventTarget implements PersistenceEventTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let listenerSet = this.listeners.get(type);
    if (!listenerSet) {
      listenerSet = new Set();
      this.listeners.set(type, listenerSet);
    }
    listenerSet.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function validateSampleItem(rawValue: unknown): SampleItem | null {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return null;
  const candidate = rawValue as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || typeof candidate.label !== 'string') return null;
  return {
    id: candidate.id,
    label: candidate.label,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : undefined,
  };
}

class FakeRemoteServer {
  private readonly store = new Map<string, SampleItem[]>();

  seed(scopeKey: string, items: SampleItem[]): void {
    this.store.set(
      scopeKey,
      items.map((item) => ({ ...item }))
    );
  }

  snapshot(scopeKey: string): SampleItem[] {
    return (this.store.get(scopeKey) ?? []).map((item) => ({ ...item }));
  }

  applyOperation(
    scopeKey: string,
    operation: PendingOperation<SampleItem>
  ): ApiMutationResult<SampleItem> {
    const list = this.snapshot(scopeKey);
    if (operation.type === 'delete') {
      const nextList = list.filter((item) => item.id !== operation.itemId);
      this.store.set(scopeKey, nextList);
      return { status: 'ok', snapshot: this.snapshot(scopeKey) };
    }

    if (!operation.item) {
      return { status: 'validation-error', message: 'Missing item' };
    }

    const existingIndex = list.findIndex((item) => item.id === operation.item!.id);
    if (operation.type === 'update' && existingIndex < 0) {
      return {
        status: 'obsolete',
        snapshot: this.snapshot(scopeKey),
        message: 'Target deleted',
      };
    }

    const canonicalItem: SampleItem = {
      ...operation.item,
      updatedAt: '2026-11-24T21:00:00Z',
    };
    if (existingIndex >= 0) {
      list[existingIndex] = canonicalItem;
    } else {
      list.push(canonicalItem);
    }
    this.store.set(scopeKey, list);
    return { status: 'ok', item: canonicalItem, snapshot: this.snapshot(scopeKey) };
  }
}

describe('persistence controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drains a shared queue once across tabs while a create request is delayed', async () => {
    const storage = new FakeBrowserStorage();
    const lockManager = new FakeLockManager();
    const server = new FakeRemoteServer();
    const creationGate = Promise.withResolvers<void>();
    const sentOperations: string[] = [];
    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
      sendOperation: async (scopeKey, operation) => {
        sentOperations.push(operation.type);
        if (operation.type === 'create') await creationGate.promise;
        return server.applyOperation(scopeKey, operation);
      },
    };
    const makeController = () =>
      new PersistenceController<SampleItem>({
        scopeKey: 'shared-article',
        cacheStorageKey: 'cache',
        pendingStorageKey: 'pending',
        getItemId: (item) => item.id,
        validateItem: validateSampleItem,
        storage,
        lockManager,
        api,
        eventTarget: null,
      });
    const firstTab = makeController();
    const secondTab = makeController();
    await firstTab.init();
    firstTab.enqueueCreate({ id: 'highlight', label: 'selected text' });
    const secondTabInitialization = secondTab.init();
    secondTab.enqueueDelete('highlight');
    expect(sentOperations).toEqual(['create']);

    creationGate.resolve();
    await Promise.all([firstTab.flushQueue(), secondTabInitialization]);
    expect(sentOperations).toEqual(['create', 'delete']);
    expect(server.snapshot('shared-article')).toEqual([]);
    expect(storage.readJson('pending')).toEqual({});
    expect(firstTab.getVisibleItems()).toEqual([]);
    expect(secondTab.getVisibleItems()).toEqual([]);
    firstTab.destroy();
    secondTab.destroy();
  });

  it('retains changes locally without sending unsafe mutations when Web Locks are unavailable', async () => {
    const sendOperation = vi.fn(async () => ({ status: 'ok' as const }));
    const controller = new PersistenceController<SampleItem>({
      scopeKey: 'article',
      cacheStorageKey: 'cache',
      pendingStorageKey: 'pending',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      storage: new FakeBrowserStorage(),
      lockManager: null,
      eventTarget: null,
      api: { fetchSnapshot: async () => ({ status: 'ok', items: [] }), sendOperation },
    });
    await controller.init();
    controller.enqueueCreate({ id: 'local', label: 'keep locally' });
    await controller.flushQueue();
    expect(sendOperation).not.toHaveBeenCalled();
    expect(controller.getStatus().kind).toBe('local-only');
    expect(controller.getPendingOperations()).toHaveLength(1);
    expect(controller.getVisibleItems()).toEqual([{ id: 'local', label: 'keep locally' }]);
    controller.destroy();
  });

  it.each(['update', 'delete'] as const)(
    'persists rejected creates without blocking other changes and allows recovery by %s after reload',
    async (recoveryType) => {
      const storage = new FakeBrowserStorage();
      const lockManager = new FakeLockManager();
      const server = new FakeRemoteServer();
      const sendOperation = vi.fn(
        async (scopeKey: string, operation: PendingOperation<SampleItem>) => {
          if (operation.item?.label === 'invalid') {
            return { status: 'validation-error' as const, message: 'Invalid label' };
          }
          return server.applyOperation(scopeKey, operation);
        }
      );
      const makeController = () =>
        new PersistenceController<SampleItem>({
          scopeKey: 'article',
          cacheStorageKey: 'cache',
          pendingStorageKey: 'pending',
          getItemId: (item) => item.id,
          validateItem: validateSampleItem,
          storage,
          lockManager,
          eventTarget: null,
          api: {
            fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
            sendOperation,
          },
        });
      const originalController = makeController();
      await originalController.init();
      originalController.enqueueCreate({ id: 'rejected', label: 'invalid' });
      await originalController.flushQueue();
      originalController.enqueueCreate({ id: 'other', label: 'valid' });
      await originalController.flushQueue();
      expect(server.snapshot('article').map((item) => item.id)).toEqual(['other']);
      expect(originalController.getStatus().lastError).toBe('Invalid label');
      expect(originalController.getPendingOperations()[0].rejectionMessage).toBe('Invalid label');
      originalController.destroy();

      const reloadedController = makeController();
      await reloadedController.init();
      await reloadedController.retry();
      expect(
        sendOperation.mock.calls.filter(([, operation]) => operation.item?.label === 'invalid')
      ).toHaveLength(1);
      expect(reloadedController.getVisibleItems().map((item) => item.id)).toContain('rejected');
      if (recoveryType === 'update') {
        reloadedController.enqueueUpdate({ id: 'rejected', label: 'corrected' });
      } else {
        reloadedController.enqueueDelete('rejected');
      }
      await reloadedController.flushQueue();
      expect(reloadedController.getPendingOperations()).toEqual([]);
      expect(reloadedController.getStatus().kind).toBe('confirmed');
      expect(server.snapshot('article').find((item) => item.id === 'rejected')?.label).toBe(
        recoveryType === 'update' ? 'corrected' : undefined
      );
      reloadedController.destroy();
    }
  );

  it('recovers when a correction was queued before a create was rejected', async () => {
    const server = new FakeRemoteServer();
    const rejectionGate = Promise.withResolvers<void>();
    const controller = new PersistenceController<SampleItem>({
      scopeKey: 'article',
      cacheStorageKey: 'cache',
      pendingStorageKey: 'pending',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      storage: new FakeBrowserStorage(),
      lockManager: new FakeLockManager(),
      eventTarget: null,
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [] }),
        sendOperation: async (scopeKey, operation) => {
          if (operation.item?.label === 'invalid') {
            await rejectionGate.promise;
            return { status: 'validation-error', message: 'Invalid label' };
          }
          return server.applyOperation(scopeKey, operation);
        },
      },
    });
    await controller.init();
    controller.enqueueCreate({ id: 'annotation', label: 'invalid' });
    controller.enqueueUpdate({ id: 'annotation', label: 'corrected' });
    rejectionGate.resolve();
    await controller.flushQueue();
    expect(server.snapshot('article')[0].label).toBe('corrected');
    expect(controller.getPendingOperations()).toEqual([]);
    controller.destroy();
  });

  it('replays offline creates, updates, and deletes across reloads and converges in order', async () => {
    const storage = new FakeBrowserStorage();
    const server = new FakeRemoteServer();
    let online = false;
    const sentOperations: string[] = [];

    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async (scopeKey) => {
        if (!online) return { status: 'error', message: 'Offline' };
        return { status: 'ok', items: server.snapshot(scopeKey) };
      },
      sendOperation: async (scopeKey, operation) => {
        sentOperations.push(`${operation.type}:${operation.itemId}`);
        if (!online) return { status: 'transient-error', message: 'Offline' };
        return server.applyOperation(scopeKey, operation);
      },
    };

    const offlineController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-1',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage,
      eventTarget: new FakeEventTarget(),
      maxAutoRetries: 0,
    });

    await offlineController.init();
    offlineController.enqueueCreate({ id: 'a', label: 'initial' });
    offlineController.enqueueUpdate({ id: 'a', label: 'edited' });
    offlineController.enqueueCreate({ id: 'b', label: 'to delete' });
    offlineController.enqueueDelete('b');
    await offlineController.flushQueue();

    expect(offlineController.getVisibleItems()).toEqual([{ id: 'a', label: 'edited' }]);
    expect(offlineController.getPendingOperations()).toHaveLength(4);
    offlineController.destroy();

    // Simulate page reload after connectivity returns
    online = true;
    const eventTarget = new FakeEventTarget();
    const reloadedController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-1',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage,
      eventTarget,
    });

    await reloadedController.init();

    expect(reloadedController.getPendingOperations()).toHaveLength(0);
    expect(reloadedController.getStatus().kind).toBe('confirmed');
    expect(server.snapshot('post-1')).toEqual([
      { id: 'a', label: 'edited', updatedAt: '2026-11-24T21:00:00Z' },
    ]);
    expect(reloadedController.getVisibleItems()).toEqual(server.snapshot('post-1'));
    expect(sentOperations.slice(-4)).toEqual(['create:a', 'update:a', 'create:b', 'delete:b']);
    reloadedController.destroy();
  });

  it('handles lost save acknowledgment followed by delete without resurrecting the item', async () => {
    const storage = new FakeBrowserStorage();
    const server = new FakeRemoteServer();
    let dropFirstResponse = true;

    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
      sendOperation: async (scopeKey, operation) => {
        const outcome = server.applyOperation(scopeKey, operation);
        if (dropFirstResponse && operation.type === 'create') {
          dropFirstResponse = false;
          // Server persisted it, but browser missed acknowledgment
          return { status: 'transient-error', message: 'Connection reset after write' };
        }
        return outcome;
      },
    };

    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-lost-ack',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage,
      eventTarget: new FakeEventTarget(),
      maxAutoRetries: 0,
    });

    await controller.init();
    controller.enqueueCreate({ id: 'x', label: 'saved then deleted' });
    await controller.flushQueue();

    expect(server.snapshot('post-lost-ack')).toHaveLength(1);
    expect(controller.getStatus().kind).toBe('sync-error');

    controller.enqueueDelete('x');
    await controller.flushQueue();

    expect(controller.getPendingOperations()).toEqual([]);
    expect(controller.getVisibleItems()).toEqual([]);
    expect(server.snapshot('post-lost-ack')).toEqual([]);
    controller.destroy();
  });

  it('preserves newer edits queued while an older operation is still in flight', async () => {
    const storage = new FakeBrowserStorage();
    const server = new FakeRemoteServer();

    let releaseFirstSend: (() => void) | null = null;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let callCount = 0;

    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
      sendOperation: async (scopeKey, operation) => {
        callCount += 1;
        if (callCount === 1) {
          await firstSendGate;
        }
        return server.applyOperation(scopeKey, operation);
      },
    };

    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-inflight',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage,
      eventTarget: new FakeEventTarget(),
    });

    await controller.init();
    controller.enqueueCreate({ id: 'item-1', label: 'v1' });
    const flushPromise = controller.flushQueue();

    // While v1 create is still in flight, enqueue v2 update
    controller.enqueueUpdate({ id: 'item-1', label: 'v2' });
    expect(controller.getVisibleItems()).toEqual([{ id: 'item-1', label: 'v2' }]);

    releaseFirstSend?.();
    await flushPromise;

    expect(controller.getPendingOperations()).toEqual([]);
    expect(server.snapshot('post-inflight')).toEqual([
      { id: 'item-1', label: 'v2', updatedAt: '2026-11-24T21:00:00Z' },
    ]);
    expect(controller.getVisibleItems()[0].label).toBe('v2');
    controller.destroy();
  });

  it('rejects stale GET snapshots when local mutations occur while refresh is in flight', async () => {
    const storage = new FakeBrowserStorage();
    let releaseStaleGet: (() => void) | null = null;
    const staleGetGate = new Promise<void>((resolve) => {
      releaseStaleGet = resolve;
    });

    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async () => {
        await staleGetGate;
        return { status: 'ok', items: [{ id: 'old', label: 'stale server copy' }] };
      },
      sendOperation: async (_scopeKey, operation) => ({
        status: 'ok',
        item: operation.item,
      }),
    };

    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-stale-get',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage,
      eventTarget: new FakeEventTarget(),
    });

    const refreshPromise = controller.refresh();
    controller.enqueueCreate({ id: 'fresh', label: 'newer local action' });
    await controller.flushQueue();

    releaseStaleGet?.();
    await refreshPromise;

    expect(controller.getVisibleItems().map((item) => item.id)).toEqual(['fresh']);
    controller.destroy();
  });

  it('drops confirmed deletions even with a stale browser cache and clears obsolete updates silently', async () => {
    const storage = new FakeBrowserStorage();
    storage.seedJson('test_cache_v1', {
      'post-del': [
        { id: 'deleted-on-server', label: 'stale cached copy' },
        { id: 'still-there', label: 'confirmed copy' },
      ],
    });
    // User queued an edit to deleted-on-server before receiving server deletion
    storage.seedJson('test_pending_v1', {
      'post-del': [
        {
          opId: 'op_obsolete',
          type: 'update',
          itemId: 'deleted-on-server',
          item: { id: 'deleted-on-server', label: 'edited stale item' },
          queuedAt: '2026-11-24T20:00:00Z',
        },
      ],
    });

    const server = new FakeRemoteServer();
    server.seed('post-del', [{ id: 'still-there', label: 'confirmed copy' }]);

    const statuses: PersistenceStatus[] = [];
    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-del',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
        sendOperation: async (scopeKey, op) => server.applyOperation(scopeKey, op),
      },
      storage,
      eventTarget: new FakeEventTarget(),
      onStateChange: (_items, status) => statuses.push(status),
    });

    await controller.init();

    expect(controller.getPendingOperations()).toEqual([]);
    expect(controller.getVisibleItems()).toEqual([{ id: 'still-there', label: 'confirmed copy' }]);
    expect(controller.getStatus().kind).toBe('confirmed');
    expect(statuses.some((status) => status.kind === 'sync-error')).toBe(false);
    controller.destroy();
  });

  it('hides pending deletions against stale server snapshots until server acknowledges', async () => {
    const storage = new FakeBrowserStorage();
    storage.seedJson('test_cache_v1', {
      'post-pend-del': [{ id: 'x', label: 'server item' }],
    });
    storage.seedJson('test_pending_v1', {
      'post-pend-del': [
        {
          opId: 'op_del_1',
          type: 'delete',
          itemId: 'x',
          queuedAt: '2026-11-24T20:00:00Z',
        },
      ],
    });

    expect(
      applyPendingOperations(
        [{ id: 'x', label: 'server item' }],
        [
          {
            opId: 'op_del_1',
            type: 'delete',
            itemId: 'x',
            queuedAt: '2026-11-24T20:00:00Z',
          },
        ],
        (item) => item.id
      )
    ).toEqual([]);

    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-pend-del',
      cacheStorageKey: 'test_cache_v1',
      pendingStorageKey: 'test_pending_v1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [{ id: 'x', label: 'server item' }] }),
        sendOperation: async () => ({ status: 'unavailable' }),
      },
      storage,
      eventTarget: new FakeEventTarget(),
    });

    await controller.init();
    expect(controller.getVisibleItems()).toEqual([]);
    expect(controller.getStatus().kind).toBe('local-only');
    controller.destroy();
  });

  it('synchronizes confirmed and pending changes across tabs via storage events while isolating namespaces', async () => {
    const sharedStorage = new FakeBrowserStorage();
    const tab1Events = new FakeEventTarget();
    const tab2Events = new FakeEventTarget();
    const server = new FakeRemoteServer();

    const makeAdapter = (): PersistenceApiAdapter<SampleItem> => ({
      fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
      sendOperation: async (scopeKey, op) => server.applyOperation(scopeKey, op),
    });

    const tab1 = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-tabs',
      cacheStorageKey: 'annotations_cache',
      pendingStorageKey: 'annotations_pending',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: makeAdapter(),
      storage: sharedStorage,
      eventTarget: tab1Events,
    });

    const tab2 = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-tabs',
      cacheStorageKey: 'annotations_cache',
      pendingStorageKey: 'annotations_pending',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: makeAdapter(),
      storage: sharedStorage,
      eventTarget: tab2Events,
    });

    const unrelatedFeature = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-tabs',
      cacheStorageKey: 'bookmarks_cache',
      pendingStorageKey: 'bookmarks_pending',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: makeAdapter(),
      storage: sharedStorage,
      eventTarget: tab2Events,
    });

    await Promise.all([tab1.init(), tab2.init(), unrelatedFeature.init()]);

    tab1.enqueueCreate({ id: 'tab1-item', label: 'from tab 1' });
    await tab1.flushQueue();

    // Simulate browser storage event firing in tab 2 when tab 1 updated annotations_cache
    tab2Events.dispatch('storage', { key: 'annotations_cache' });

    expect(tab2.getVisibleItems().map((item) => item.id)).toEqual(['tab1-item']);
    expect(unrelatedFeature.getVisibleItems()).toEqual([]);

    // Unrelated storage key does not affect annotations namespace
    const beforeItems = tab2.getVisibleItems();
    tab2Events.dispatch('storage', { key: 'unrelated_key' });
    expect(tab2.getVisibleItems()).toEqual(beforeItems);

    tab1.destroy();
    tab2.destroy();
    unrelatedFeature.destroy();
  });

  it('surfaces storage-error, local-only, non-retrying validation-error, and bounded backoff + manual retry', async () => {
    vi.useFakeTimers();

    // 1. Storage write failure
    const failingStorage = new FakeBrowserStorage();
    failingStorage.throwOnSet = true;
    const storageErrorController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-err',
      cacheStorageKey: 'c1',
      pendingStorageKey: 'p1',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [] }),
        sendOperation: async () => ({ status: 'ok' }),
      },
      storage: failingStorage,
      eventTarget: new FakeEventTarget(),
    });
    await storageErrorController.init();
    const failEnqueue = storageErrorController.enqueueCreate({ id: 's1', label: 'fail' });
    expect(failEnqueue.ok).toBe(false);
    expect(storageErrorController.getStatus().kind).toBe('storage-error');
    expect(storageErrorController.getVisibleItems()).toEqual([]);
    storageErrorController.destroy();

    // 2. Validation error does not retry indefinitely
    const validationStorage = new FakeBrowserStorage();
    let validationSendCalls = 0;
    const validationController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-val',
      cacheStorageKey: 'c2',
      pendingStorageKey: 'p2',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [] }),
        sendOperation: async () => {
          validationSendCalls += 1;
          return { status: 'validation-error', message: 'Text too long' };
        },
      },
      storage: validationStorage,
      eventTarget: new FakeEventTarget(),
      baseRetryDelayMs: 100,
      maxAutoRetries: 3,
    });
    await validationController.init();
    validationController.enqueueCreate({ id: 'v1', label: 'bad' });
    await vi.runAllTimersAsync();
    expect(validationSendCalls).toBe(1);
    expect(validationController.getStatus().kind).toBe('sync-error');
    expect(validationController.getStatus().lastError).toBe('Text too long');
    validationController.destroy();

    // 3. Transient error uses bounded backoff, then recovers via online / manual retry
    const retryStorage = new FakeBrowserStorage();
    const retryEvents = new FakeEventTarget();
    let failTransient = true;
    let transientAttempts = 0;
    const retryController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-retry',
      cacheStorageKey: 'c3',
      pendingStorageKey: 'p3',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async (): Promise<ApiFetchResult<SampleItem>> =>
          failTransient
            ? { status: 'error', message: 'Down' }
            : { status: 'ok', items: [{ id: 'r1', label: 'ok' }] },
        sendOperation: async (_scopeKey, op) => {
          transientAttempts += 1;
          if (failTransient) {
            return { status: 'transient-error', message: 'Server 503' };
          }
          return { status: 'ok', item: op.item };
        },
      },
      storage: retryStorage,
      eventTarget: retryEvents,
      baseRetryDelayMs: 50,
      maxRetryDelayMs: 100,
      maxAutoRetries: 2,
    });

    await retryController.init();
    retryController.enqueueCreate({ id: 'r1', label: 'ok' });
    await vi.advanceTimersByTimeAsync(200);
    // Initial attempt + 2 bounded retries = 3 total attempts, then stops
    expect(transientAttempts).toBe(3);
    expect(retryController.getStatus().kind).toBe('sync-error');

    failTransient = false;
    await retryController.retry();
    expect(transientAttempts).toBe(4);
    expect(retryController.getStatus().kind).toBe('confirmed');
    retryController.destroy();
  });

  it('surfaces storage-error and preserves storage when cache or pending JSON is corrupted', async () => {
    const server = new FakeRemoteServer();
    server.seed('post-corrupt', [{ id: 'srv-1', label: 'server item' }]);

    const api: PersistenceApiAdapter<SampleItem> = {
      fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
      sendOperation: async (scopeKey, op) => server.applyOperation(scopeKey, op),
    };

    // 1. Corrupted pending storage key on init + enqueueCreate
    const corruptedPendingStorage = new FakeBrowserStorage();
    corruptedPendingStorage.setItem(
      'cache_corrupt_test',
      JSON.stringify({ 'other-post': [{ id: 'o1', label: 'keep' }] })
    );
    corruptedPendingStorage.setItem('pending_corrupt_test', '{corrupted-pending');

    const pendingCorruptController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-corrupt',
      cacheStorageKey: 'cache_corrupt_test',
      pendingStorageKey: 'pending_corrupt_test',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage: corruptedPendingStorage,
      eventTarget: new FakeEventTarget(),
    });

    await pendingCorruptController.init();
    expect(pendingCorruptController.getStatus().kind).toBe('storage-error');
    expect(corruptedPendingStorage.getItem('pending_corrupt_test')).toBe('{corrupted-pending');

    const enqueueWhileCorrupt = pendingCorruptController.enqueueCreate({ id: 'n1', label: 'new' });
    expect(enqueueWhileCorrupt.ok).toBe(false);
    expect(pendingCorruptController.getStatus().kind).toBe('storage-error');
    expect(corruptedPendingStorage.getItem('pending_corrupt_test')).toBe('{corrupted-pending');
    pendingCorruptController.destroy();

    // 2. Non-object corrupted cache storage key on refresh
    const corruptedCacheStorage = new FakeBrowserStorage();
    corruptedCacheStorage.setItem('cache_non_object', '[]');

    const cacheCorruptController = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-corrupt',
      cacheStorageKey: 'cache_non_object',
      pendingStorageKey: 'pending_valid_test',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api,
      storage: corruptedCacheStorage,
      eventTarget: new FakeEventTarget(),
    });

    await cacheCorruptController.init();
    expect(cacheCorruptController.getStatus().kind).toBe('storage-error');
    expect(corruptedCacheStorage.getItem('cache_non_object')).toBe('[]');

    await cacheCorruptController.refresh();
    expect(cacheCorruptController.getStatus().kind).toBe('storage-error');
    expect(corruptedCacheStorage.getItem('cache_non_object')).toBe('[]');
    cacheCorruptController.destroy();
  });

  it('automatically re-flushes operations enqueued while flushQueue is releasing its lock', async () => {
    const storage = new FakeBrowserStorage();
    const server = new FakeRemoteServer();
    let releaseFirstLock: (() => void) | null = null;
    let markTaskReturned: (() => void) | null = null;
    let interceptedFirstLock = false;
    const firstTaskReturned = new Promise<void>((resolve) => {
      markTaskReturned = resolve;
    });

    const deferredReleaseLockManager: PersistenceLockManager = {
      async request(_name, task) {
        await task();
        if (!interceptedFirstLock) {
          interceptedFirstLock = true;
          await new Promise<void>((resolve) => {
            releaseFirstLock = resolve;
            markTaskReturned?.();
          });
        }
      },
    };

    const controller = new PersistenceController<SampleItem>({
      lockManager: deferredReleaseLockManager,
      scopeKey: 'post-lock-race',
      cacheStorageKey: 'cache_race',
      pendingStorageKey: 'pending_race',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
        sendOperation: async (scopeKey, op) => server.applyOperation(scopeKey, op),
      },
      storage,
      eventTarget: new FakeEventTarget(),
    });

    await controller.init();
    controller.enqueueCreate({ id: 'first', label: 'first op' });
    const firstFlushPromise = controller.flushQueue();

    await firstTaskReturned;
    // Enqueue a second op after runFlush() finished, before lockManager.request() resolved.
    controller.enqueueCreate({ id: 'second', label: 'queued during lock release' });
    releaseFirstLock?.();

    await firstFlushPromise;
    await controller.flushQueue();

    expect(controller.getPendingOperations()).toEqual([]);
    expect(controller.getStatus().kind).toBe('confirmed');
    expect(server.snapshot('post-lock-race').map((item) => item.id)).toEqual(['first', 'second']);
    controller.destroy();
  });

  it('recomputes cross-tab storage event status accurately for resolved rejections and local-only counts', async () => {
    const sharedStorage = new FakeBrowserStorage();
    const tab2Events = new FakeEventTarget();
    const server = new FakeRemoteServer();

    // 1. Seed a rejected op followed by storage-event resolution from Tab 1
    sharedStorage.seedJson('pending_sync_status', {
      'post-sync-status': [
        {
          opId: 'op_rejected',
          type: 'create',
          itemId: 'item-1',
          item: { id: 'item-1', label: 'too long' },
          queuedAt: '2026-11-24T21:00:00Z',
          rejectionMessage: 'Text too long',
        },
      ],
    });

    let simulateUnavailable = false;
    const tab2 = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-sync-status',
      cacheStorageKey: 'cache_sync_status',
      pendingStorageKey: 'pending_sync_status',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
        sendOperation: async (scopeKey, op) =>
          simulateUnavailable ? { status: 'unavailable' } : server.applyOperation(scopeKey, op),
      },
      storage: sharedStorage,
      eventTarget: tab2Events,
    });

    await tab2.init();
    expect(tab2.getStatus()).toMatchObject({
      kind: 'sync-error',
      canRetry: false,
      lastError: 'Text too long',
    });

    // Tab 1 replaces the rejected op with a valid correction -> Tab 2 must clear stale error
    sharedStorage.seedJson('pending_sync_status', {
      'post-sync-status': [
        {
          opId: 'op_fixed',
          type: 'create',
          itemId: 'item-1',
          item: { id: 'item-1', label: 'fixed' },
          queuedAt: '2026-11-24T21:01:00Z',
        },
      ],
    });
    tab2Events.dispatch('storage', { key: 'pending_sync_status' });
    expect(tab2.getStatus()).toMatchObject({
      kind: 'pending',
      pendingCount: 1,
      canRetry: true,
    });
    expect(tab2.getStatus().lastError).toBeUndefined();

    // 2. In local-only mode, additional pending ops from Tab 1 update Tab 2's count message
    simulateUnavailable = true;
    await tab2.flushQueue();
    expect(tab2.getStatus()).toMatchObject({
      kind: 'local-only',
      pendingCount: 1,
    });

    sharedStorage.seedJson('pending_sync_status', {
      'post-sync-status': [
        {
          opId: 'op_fixed',
          type: 'create',
          itemId: 'item-1',
          item: { id: 'item-1', label: 'fixed' },
          queuedAt: '2026-11-24T21:01:00Z',
        },
        {
          opId: 'op_second',
          type: 'create',
          itemId: 'item-2',
          item: { id: 'item-2', label: 'second' },
          queuedAt: '2026-11-24T21:02:00Z',
        },
      ],
    });
    tab2Events.dispatch('storage', { key: 'pending_sync_status' });
    expect(tab2.getStatus().kind).toBe('local-only');
    expect(tab2.getStatus().pendingCount).toBe(2);
    expect(tab2.getStatus().message).toContain('2 pending sync');

    // 3. Rejection synced by another tab surfaces even from local-only
    sharedStorage.seedJson('pending_sync_status', {
      'post-sync-status': [
        {
          opId: 'op_second',
          type: 'create',
          itemId: 'item-2',
          item: { id: 'item-2', label: 'bad' },
          queuedAt: '2026-11-24T21:03:00Z',
          rejectionMessage: 'Note exceeds limit',
        },
      ],
    });
    tab2Events.dispatch('storage', { key: 'pending_sync_status' });
    expect(tab2.getStatus()).toMatchObject({
      kind: 'sync-error',
      pendingCount: 1,
      lastError: 'Note exceeds limit',
      canRetry: false,
    });
    tab2.destroy();
  });

  it('preserves canRetry on validateMutationItem failure when retryable operations are queued', async () => {
    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-val-retry',
      cacheStorageKey: 'cache_val_retry',
      pendingStorageKey: 'pending_val_retry',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      validateMutationItem: (item) => (item.label.length > 10 ? 'Too long' : null),
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [] }),
        sendOperation: async () => ({ status: 'transient-error', message: 'Offline' }),
      },
      storage: new FakeBrowserStorage(),
      eventTarget: new FakeEventTarget(),
      maxAutoRetries: 0,
    });

    await controller.init();
    controller.enqueueCreate({ id: 'queued-1', label: 'ok' });
    await controller.flushQueue();
    expect(controller.getStatus().kind).toBe('sync-error');
    expect(controller.getStatus().canRetry).toBe(true);

    const rejectedEnqueue = controller.enqueueCreate({ id: 'too-long', label: 'way too long label' });
    expect(rejectedEnqueue.ok).toBe(false);
    expect(controller.getStatus().kind).toBe('sync-error');
    expect(controller.getStatus().canRetry).toBe(true);
    expect(controller.getStatus().lastError).toBe('Too long');
    controller.destroy();
  });

  it('refreshes confirmed server updates in init and retry even when a rejected op remains queued', async () => {
    const storage = new FakeBrowserStorage();
    storage.seedJson('pending_refresh_with_rejected', {
      'post-refresh-rejected': [
        {
          opId: 'op_rejected_only',
          type: 'create',
          itemId: 'rejected-local',
          item: { id: 'rejected-local', label: 'too long' },
          queuedAt: '2026-11-24T21:00:00Z',
          rejectionMessage: 'Validation rejected',
        },
      ],
    });

    const server = new FakeRemoteServer();
    server.seed('post-refresh-rejected', [{ id: 'srv-1', label: 'from other tab' }]);

    const controller = new PersistenceController<SampleItem>({
      lockManager: new FakeLockManager(),
      scopeKey: 'post-refresh-rejected',
      cacheStorageKey: 'cache_refresh_with_rejected',
      pendingStorageKey: 'pending_refresh_with_rejected',
      getItemId: (item) => item.id,
      validateItem: validateSampleItem,
      api: {
        fetchSnapshot: async (scopeKey) => ({ status: 'ok', items: server.snapshot(scopeKey) }),
        sendOperation: async (scopeKey, op) => server.applyOperation(scopeKey, op),
      },
      storage,
      eventTarget: new FakeEventTarget(),
    });

    await controller.init();
    expect(controller.getVisibleItems().map((item) => item.id)).toEqual([
      'srv-1',
      'rejected-local',
    ]);
    expect(controller.getStatus()).toMatchObject({
      kind: 'sync-error',
      lastError: 'Validation rejected',
      canRetry: false,
    });

    server.seed('post-refresh-rejected', [
      { id: 'srv-1', label: 'from other tab' },
      { id: 'srv-2', label: 'added later on server' },
    ]);
    await controller.retry();
    expect(controller.getVisibleItems().map((item) => item.id)).toEqual([
      'srv-1',
      'srv-2',
      'rejected-local',
    ]);
    expect(controller.getStatus()).toMatchObject({
      kind: 'sync-error',
      lastError: 'Validation rejected',
    });
    controller.destroy();
  });

  it('reconciles canonical IDs for later queued updates/deletes, interrupted persistence, lost acks, and waiting tabs', async () => {
    const sharedStorage = new FakeBrowserStorage();
    const lockManager = new FakeLockManager();
    const tab1Events = new FakeEventTarget();
    const tab2Events = new FakeEventTarget();

    let canonicalStore: SampleItem[] = [{ id: 'canonical_1', label: 'initial server' }];
    let dropCreateAckOnce = true;
    const createInFlight = Promise.withResolvers<void>();
    let releaseCreate = false;

    const makeReconcilingApi = (): PersistenceApiAdapter<SampleItem> => ({
      fetchSnapshot: async () => ({
        status: 'ok',
        items: canonicalStore.map((item) => ({ ...item })),
      }),
      sendOperation: async (_scopeKey, operation) => {
        if (operation.type === 'create') {
          if (!releaseCreate) {
            await createInFlight.promise;
          }
          // Deduplicate any create onto canonical_1
          const nextCanonical: SampleItem = {
            id: 'canonical_1',
            label: operation.item?.label ?? 'deduped',
            updatedAt: '2026-11-26T20:00:00Z',
          };
          const existingIdx = canonicalStore.findIndex((item) => item.id === 'canonical_1');
          if (existingIdx >= 0) {
            canonicalStore[existingIdx] = nextCanonical;
          } else {
            canonicalStore.push(nextCanonical);
          }
          if (dropCreateAckOnce) {
            dropCreateAckOnce = false;
            return { status: 'transient-error', message: 'Dropped create ack' };
          }
          return {
            status: 'ok',
            item: nextCanonical,
            snapshot: canonicalStore.map((item) => ({ ...item })),
          };
        }

        if (operation.type === 'update') {
          const targetIdx = canonicalStore.findIndex((item) => item.id === operation.itemId);
          if (targetIdx < 0) {
            return {
              status: 'obsolete',
              snapshot: canonicalStore.map((item) => ({ ...item })),
            };
          }
          const updated: SampleItem = {
            id: operation.itemId,
            label: operation.item?.label ?? '',
            updatedAt: '2026-11-26T20:01:00Z',
          };
          canonicalStore[targetIdx] = updated;
          return {
            status: 'ok',
            item: updated,
            snapshot: canonicalStore.map((item) => ({ ...item })),
          };
        }

        canonicalStore = canonicalStore.filter((item) => item.id !== operation.itemId);
        return {
          status: 'ok',
          snapshot: canonicalStore.map((item) => ({ ...item })),
        };
      },
    });

    const remappedHistory: Array<[string, string]> = [];
    const buildController = (events: FakeEventTarget) =>
      new PersistenceController<SampleItem>({
        lockManager,
        scopeKey: 'canon-post',
        cacheStorageKey: 'canon_cache',
        pendingStorageKey: 'canon_pending',
        getItemId: (item) => item.id,
        validateItem: validateSampleItem,
        withItemId: (item, id) => ({ ...item, id }),
        onItemIdReconciled: (prevId, canonId) => {
          remappedHistory.push([prevId, canonId]);
        },
        api: makeReconcilingApi(),
        storage: sharedStorage,
        eventTarget: events,
        maxAutoRetries: 0,
      });

    const tab1 = buildController(tab1Events);
    const tab2 = buildController(tab2Events);
    await Promise.all([tab1.init(), tab2.init()]);

    // Enqueue create with provisional client ID, then update & delete while create is in flight
    tab1.enqueueCreate({ id: 'temp_client_1', label: 'offline create' });
    const firstFlush = tab1.flushQueue();
    tab1.enqueueUpdate({ id: 'temp_client_1', label: 'edited before ack' });
    tab1.enqueueDelete('temp_client_1');

    releaseCreate = true;
    createInFlight.resolve();
    await firstFlush;

    // Create ack was lost -> retry after simulated reload reconciles & deletes canonical_1
    tab1.destroy();
    const reloaded = buildController(tab1Events);
    await reloaded.init();

    // Waiting second tab receives storage update and observes clean canonical empty state
    tab2Events.dispatch('storage', { key: 'canon_pending' });
    tab2Events.dispatch('storage', { key: 'canon_cache' });

    expect(remappedHistory).toContainEqual(['temp_client_1', 'canonical_1']);
    expect(reloaded.getPendingOperations()).toEqual([]);
    expect(canonicalStore).toEqual([]);
    expect(reloaded.getVisibleItems()).toEqual([]);
    expect(tab2.getVisibleItems()).toEqual([]);

    // Simulated interrupted write: confirmed cache updated to canonical_1, pending still has temp create
    canonicalStore = [{ id: 'canonical_1', label: 'interrupted' }];
    sharedStorage.seedJson('canon_cache', {
      'canon-post': [{ id: 'canonical_1', label: 'interrupted', updatedAt: '2026-11-26T20:00:00Z' }],
    });
    sharedStorage.seedJson('canon_pending', {
      'canon-post': [
        {
          opId: 'op_c2',
          type: 'create',
          itemId: 'temp_client_2',
          item: { id: 'temp_client_2', label: 'interrupted' },
          queuedAt: '2026-11-26T20:02:00Z',
        },
        {
          opId: 'op_d2',
          type: 'delete',
          itemId: 'temp_client_2',
          queuedAt: '2026-11-26T20:03:00Z',
        },
      ],
    });
    const afterInterrupt = buildController(tab1Events);
    await afterInterrupt.init();
    expect(afterInterrupt.getPendingOperations()).toEqual([]);
    expect(canonicalStore).toEqual([]);
    expect(afterInterrupt.getVisibleItems()).toEqual([]);

    reloaded.destroy();
    tab2.destroy();
    afterInterrupt.destroy();
  });
});
