import { describe, expect, it, vi } from 'vitest';
import {
  createVocabularyPersistenceController,
  VOCABULARY_CACHE_STORAGE_KEY,
  VOCABULARY_PENDING_STORAGE_KEY,
  type VocabularyItem,
} from '../dictionary';
import {
  type ApiFetchResult,
  type ApiMutationResult,
  type PendingOperation,
  type PersistenceApiAdapter,
  type PersistenceEventTarget,
  type PersistenceLockManager,
  type PersistenceStorageAdapter,
} from '../persistence';
import { VOCABULARY_LIMITS } from '../../utils/vocabulary-limits';

class FakeBrowserStorage implements PersistenceStorageAdapter {
  private readonly store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  seedJson(key: string, value: unknown): void {
    this.store.set(key, JSON.stringify(value));
  }

  readJson<T>(key: string): T | null {
    const raw = this.store.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }
}

class FakeLockManager implements PersistenceLockManager {
  private readonly queues = new Map<string, Promise<void>>();

  request(name: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(name);
    const next = previous ? previous.then(task) : task();
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(name, settled);
    void settled.then(() => {
      if (this.queues.get(name) === settled) this.queues.delete(name);
    });
    return next;
  }
}

class FakeEventTarget implements PersistenceEventTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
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

function makeVocabularyItem(overrides: Partial<VocabularyItem> = {}): VocabularyItem {
  return {
    id: 'voc_local_1',
    word: 'epistemic',
    surfaceText: 'epistemic',
    phonetic: '/ˌɛpɪˈstɛmɪk/',
    meanings: [
      {
        partOfSpeech: 'adjective',
        definitions: [{ definition: 'Relating to knowledge.' }],
      },
    ],
    contextSentence: 'This creates an epistemic bottleneck.',
    contextMatchStart: 16,
    contextMatchEnd: 25,
    prefix: 'This creates an ',
    suffix: ' bottleneck.',
    createdAt: '2026-11-26T20:00:00.000Z',
    updatedAt: '2026-11-26T20:00:00.000Z',
    ...overrides,
  };
}

describe('vocabulary persistence integration', () => {
  it('uses separate storage namespaces from annotations and reconciles canonical IDs across reload and pending deletes', async () => {
    const storage = new FakeBrowserStorage();
    const lockManager = new FakeLockManager();
    const events = new FakeEventTarget();

    // Seed unrelated annotation and dictionary lookup cache namespaces
    storage.seedJson('substack_annotations_cache_v1', {
      'author/post-1': [{ id: 'ann_keep', text: 'annotation intact' }],
    });
    storage.seedJson('substack_dictionary_cache_v1', {
      epistemic: { word: 'epistemic', meanings: [] },
    });

    const serverRecords = new Map<string, VocabularyItem[]>();
    serverRecords.set('author/post-1', [
      makeVocabularyItem({
        id: 'voc_canonical_srv',
        createdAt: '2026-11-26T19:50:00.000Z',
        updatedAt: '2026-11-26T19:50:00.000Z',
      }),
    ]);

    const remappedIds: Array<[string, string]> = [];
    const api: PersistenceApiAdapter<VocabularyItem> = {
      fetchSnapshot: async (slug): Promise<ApiFetchResult<VocabularyItem>> => ({
        status: 'ok',
        items: (serverRecords.get(slug) ?? []).map((entry) => ({ ...entry })),
      }),
      sendOperation: async (
        slug,
        operation: PendingOperation<VocabularyItem>
      ): Promise<ApiMutationResult<VocabularyItem>> => {
        const list = [...(serverRecords.get(slug) ?? [])];
        if (operation.type === 'delete') {
          const next = list.filter((entry) => entry.id !== operation.itemId);
          serverRecords.set(slug, next);
          return { status: 'ok', snapshot: next };
        }
        const incoming = operation.item!;
        const existingIndex = list.findIndex(
          (entry) =>
            entry.id === incoming.id ||
            (entry.surfaceText === incoming.surfaceText &&
              entry.prefix === incoming.prefix &&
              entry.suffix === incoming.suffix)
        );
        const canonicalId = existingIndex >= 0 ? list[existingIndex].id : incoming.id;
        const saved = { ...incoming, id: canonicalId, updatedAt: '2026-11-26T20:05:00.000Z' };
        if (existingIndex >= 0) {
          list[existingIndex] = saved;
        } else {
          list.push(saved);
        }
        serverRecords.set(slug, list);
        return { status: 'ok', item: saved, snapshot: list };
      },
    };

    const offlineController = createVocabularyPersistenceController('author/post-1', {
      api,
      storage,
      lockManager,
      eventTarget: events,
      maxAutoRetries: 0,
      onItemIdReconciled: (previousId, canonicalId) => {
        remappedIds.push([previousId, canonicalId]);
      },
    });

    // Save same occurrence offline using provisional ID, then queue a delete before sync
    offlineController.enqueueCreate(makeVocabularyItem({ id: 'voc_provisional' }));
    offlineController.enqueueDelete('voc_provisional');
    expect(storage.readJson<Record<string, unknown>>(VOCABULARY_PENDING_STORAGE_KEY)).toBeTruthy();

    offlineController.destroy();

    const reloadedController = createVocabularyPersistenceController('author/post-1', {
      api,
      storage,
      lockManager,
      eventTarget: events,
      onItemIdReconciled: (previousId, canonicalId) => {
        remappedIds.push([previousId, canonicalId]);
      },
    });
    await reloadedController.init();

    expect(remappedIds).toEqual([['voc_provisional', 'voc_canonical_srv']]);
    expect(reloadedController.getVisibleItems()).toEqual([]);
    expect(reloadedController.getPendingOperations()).toEqual([]);
    expect(serverRecords.get('author/post-1')).toEqual([]);
    expect(storage.readJson(VOCABULARY_CACHE_STORAGE_KEY)).toEqual({});

    // Annotations and dictionary lookup caches untouched
    expect(storage.readJson('substack_annotations_cache_v1')).toEqual({
      'author/post-1': [{ id: 'ann_keep', text: 'annotation intact' }],
    });
    expect(storage.readJson('substack_dictionary_cache_v1')).toEqual({
      epistemic: { word: 'epistemic', meanings: [] },
    });

    reloadedController.destroy();
  });

  it('rejects oversized vocabulary mutations before enqueueing, supports missing Web Locks, and handles preview/static unavailability', async () => {
    const storage = new FakeBrowserStorage();
    const events = new FakeEventTarget();

    // 1. Missing Web Locks retains changes locally without unsafe sync
    const apiSpy = vi.fn(async () => ({ status: 'ok' as const }));
    const noLocksController = createVocabularyPersistenceController('author/post-nolock', {
      storage,
      lockManager: null,
      eventTarget: events,
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [] }),
        sendOperation: apiSpy,
      },
    });
    await noLocksController.init();
    noLocksController.enqueueCreate(makeVocabularyItem({ id: 'voc_nolock' }));
    await noLocksController.flushQueue();
    expect(apiSpy).not.toHaveBeenCalled();
    expect(noLocksController.getStatus().kind).toBe('local-only');
    expect(noLocksController.getStatus().message).toContain('localhost or HTTPS');
    noLocksController.destroy();

    // 2. Client size limits prevent invalid/oversized payloads from entering pending queue
    const lockController = createVocabularyPersistenceController('author/post-limits', {
      storage: new FakeBrowserStorage(),
      lockManager: new FakeLockManager(),
      eventTarget: new FakeEventTarget(),
      api: {
        fetchSnapshot: async () => ({ status: 'unavailable' }),
        sendOperation: async () => ({ status: 'unavailable' }),
      },
    });
    await lockController.init();
    expect(lockController.getStatus().kind).toBe('local-only');

    const oversizedOutcome = lockController.enqueueCreate(
      makeVocabularyItem({
        id: 'voc_huge',
        contextSentence: 'z'.repeat(VOCABULARY_LIMITS.contextSentence + 1),
      })
    );
    expect(oversizedOutcome.ok).toBe(false);
    expect(lockController.getPendingOperations()).toEqual([]);

    // 3. Valid item saved in preview/static mode stays local and allows removal & re-saving
    const validSave = lockController.enqueueCreate(makeVocabularyItem({ id: 'voc_local_preview' }));
    expect(validSave.ok).toBe(true);
    await lockController.flushQueue();
    expect(lockController.getVisibleItems()).toHaveLength(1);
    expect(lockController.getStatus().kind).toBe('local-only');

    lockController.enqueueDelete('voc_local_preview');
    await lockController.flushQueue();
    expect(lockController.getVisibleItems()).toEqual([]);
    lockController.destroy();
  });

  it('keeps rejected vocabulary items out of infinite retry loops while letting valid items sync', async () => {
    const storage = new FakeBrowserStorage();
    const lockManager = new FakeLockManager();
    let rejectionCalls = 0;
    const savedOnServer: VocabularyItem[] = [];

    const controller = createVocabularyPersistenceController('author/post-rej', {
      storage,
      lockManager,
      eventTarget: new FakeEventTarget(),
      api: {
        fetchSnapshot: async () => ({ status: 'ok', items: [...savedOnServer] }),
        sendOperation: async (_slug, operation) => {
          if (operation.type === 'delete') {
            const idx = savedOnServer.findIndex((item) => item.id === operation.itemId);
            if (idx >= 0) savedOnServer.splice(idx, 1);
            return { status: 'ok', snapshot: [...savedOnServer] };
          }
          if (operation.item?.word === 'badword') {
            rejectionCalls += 1;
            return { status: 'validation-error', message: 'Invalid vocabulary payload' };
          }
          if (operation.item) {
            savedOnServer.push(operation.item);
          }
          return { status: 'ok', item: operation.item, snapshot: [...savedOnServer] };
        },
      },
    });

    await controller.init();
    controller.enqueueCreate(makeVocabularyItem({ id: 'voc_bad', word: 'badword' }));
    controller.enqueueCreate(makeVocabularyItem({ id: 'voc_good', word: 'goodword', prefix: 'other ' }));
    await controller.flushQueue();

    expect(controller.getConfirmedItems().map((item) => item.id)).toEqual(['voc_good']);
    expect(controller.getStatus()).toMatchObject({
      kind: 'sync-error',
      lastError: 'Invalid vocabulary payload',
    });

    await controller.retry();
    expect(rejectionCalls).toBe(1);

    // Removing the rejected item and saving a fresh item clears the error cleanly
    controller.enqueueDelete('voc_bad');
    controller.enqueueCreate(makeVocabularyItem({ id: 'voc_fixed', word: 'fixedword' }));
    await controller.flushQueue();
    expect(controller.getStatus().kind).toBe('confirmed');
    expect(controller.getConfirmedItems().map((item) => item.id).sort()).toEqual([
      'voc_fixed',
      'voc_good',
    ]);
    controller.destroy();
  });
});
