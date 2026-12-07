/**
 * persistence.ts
 *
 * Shared DOM-independent browser persistence controller coordinating a confirmed
 * server snapshot store, a durable FIFO pending mutation queue, retry backoff,
 * stale-snapshot generation rejection, and cross-tab storage synchronization.
 */

export type PersistenceOperationType = 'create' | 'update' | 'delete';

export interface PendingOperation<TItem> {
  opId: string;
  type: PersistenceOperationType;
  itemId: string;
  item?: TItem;
  queuedAt: string;
  rejectionMessage?: string;
}

export type PersistenceStatusKind =
  'confirmed' | 'pending' | 'local-only' | 'storage-error' | 'sync-error';

export interface PersistenceStatus {
  kind: PersistenceStatusKind;
  pendingCount: number;
  message: string;
  canRetry: boolean;
  lastError?: string;
}

export type ApiMutationResult<TItem> =
  | { status: 'ok'; item?: TItem; snapshot?: TItem[] }
  | { status: 'obsolete'; snapshot?: TItem[]; message?: string }
  | { status: 'unavailable'; message?: string }
  | { status: 'validation-error'; message: string }
  | { status: 'transient-error'; message: string };

export type ApiFetchResult<TItem> =
  | { status: 'ok'; items: TItem[] }
  | { status: 'unavailable'; message?: string }
  | { status: 'error'; message: string };

export interface PersistenceStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface PersistenceEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface PersistenceLockManager {
  request(name: string, task: () => Promise<void>): Promise<void>;
}

export interface PersistenceApiAdapter<TItem> {
  fetchSnapshot(scopeKey: string): Promise<ApiFetchResult<TItem>>;
  sendOperation(
    scopeKey: string,
    operation: PendingOperation<TItem>
  ): Promise<ApiMutationResult<TItem>>;
}

export interface PersistenceControllerOptions<TItem> {
  scopeKey: string;
  cacheStorageKey: string;
  pendingStorageKey: string;
  getItemId: (item: TItem) => string;
  validateItem: (raw: unknown) => TItem | null;
  validateMutationItem?: (item: TItem) => string | null;
  withItemId?: (item: TItem, id: string) => TItem;
  findCanonicalItem?: (operationItem: TItem, confirmedItems: readonly TItem[]) => TItem | undefined;
  onItemIdReconciled?: (previousId: string, canonicalId: string) => void;
  api: PersistenceApiAdapter<TItem>;
  storage?: PersistenceStorageAdapter | null;
  eventTarget?: PersistenceEventTarget | null;
  lockManager?: PersistenceLockManager | null;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  maxAutoRetries?: number;
  generateOpId?: () => string;
  now?: () => string;
  onStateChange?: (items: TItem[], status: PersistenceStatus) => void;
}

export interface JsonPersistenceApiAdapterOptions<TItem> {
  endpoint: string;
  itemField: string;
  listField: string;
  validateItem: (raw: unknown) => TItem | null;
  missingItemMessage?: string;
}

async function _safeReadJsonResponse(response: Response): Promise<unknown> {
  if (typeof response.json !== 'function') {
    return null;
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function _isJsonResponse(response: Response): boolean {
  const contentType = response.headers?.get?.('content-type');
  if (!contentType) return true;
  return contentType.toLowerCase().includes('json');
}

function _extractErrorMessage(payload: unknown, fallbackStatus?: number): string {
  if (_isPlainObject(payload) && typeof payload.error === 'string' && payload.error.trim()) {
    return payload.error;
  }
  return fallbackStatus ? `HTTP ${fallbackStatus}` : 'Request failed';
}

function _normalizeSnapshotList<TItem>(
  rawList: unknown,
  validateItem: (raw: unknown) => TItem | null
): TItem[] | undefined {
  if (!Array.isArray(rawList)) return undefined;
  const validatedItems: TItem[] = [];
  for (const entry of rawList) {
    const validItem = validateItem(entry);
    if (validItem) {
      validatedItems.push(validItem);
    }
  }
  return validatedItems;
}

function _classifyMutationErrorResponse<TItem>(
  response: Response,
  payload: unknown,
  listField: string,
  validateItem: (raw: unknown) => TItem | null,
  includeObsoleteAnd413: boolean
): ApiMutationResult<TItem> {
  const payloadRecord = _isPlainObject(payload) ? payload : null;

  if (includeObsoleteAnd413 && response.status === 404 && payloadRecord?.obsolete === true) {
    return {
      status: 'obsolete',
      snapshot: _normalizeSnapshotList(payloadRecord[listField], validateItem),
      message: _extractErrorMessage(payloadRecord, response.status),
    };
  }

  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return { status: 'unavailable' };
  }

  if (
    response.status === 400 ||
    response.status === 422 ||
    (includeObsoleteAnd413 && response.status === 413)
  ) {
    return {
      status: 'validation-error',
      message: _extractErrorMessage(payload, response.status),
    };
  }

  return {
    status: 'transient-error',
    message: _extractErrorMessage(payload, response.status),
  };
}

/**
 * Builds a PersistenceApiAdapter for scoped JSON REST endpoints supporting GET, POST, and DELETE.
 */
export function createJsonPersistenceApiAdapter<TItem extends { createdAt?: string; updatedAt?: string }>(
  options: JsonPersistenceApiAdapterOptions<TItem>
): PersistenceApiAdapter<TItem> {
  const { endpoint, itemField, listField, validateItem } = options;
  const missingItemMessage = options.missingItemMessage ?? 'Missing item payload';

  return {
    async fetchSnapshot(slug: string): Promise<ApiFetchResult<TItem>> {
      try {
        const response = await fetch(`${endpoint}?slug=${encodeURIComponent(slug)}`);
        if (!response.ok) {
          if (response.status === 404 || response.status === 405 || response.status === 501) {
            return { status: 'unavailable' };
          }
          const errorPayload = await _safeReadJsonResponse(response);
          return {
            status: 'error',
            message: _extractErrorMessage(errorPayload, response.status),
          };
        }

        if (!_isJsonResponse(response)) {
          return { status: 'unavailable' };
        }

        const parsedPayload = await _safeReadJsonResponse(response);
        if (!Array.isArray(parsedPayload)) {
          return { status: 'unavailable' };
        }

        return {
          status: 'ok',
          items: _normalizeSnapshotList(parsedPayload, validateItem) ?? [],
        };
      } catch (networkError) {
        return {
          status: 'error',
          message: networkError instanceof Error ? networkError.message : 'Network error',
        };
      }
    },

    async sendOperation(
      slug: string,
      operation: PendingOperation<TItem>
    ): Promise<ApiMutationResult<TItem>> {
      if (operation.type === 'delete') {
        try {
          const response = await fetch(
            `${endpoint}?slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(operation.itemId)}`,
            { method: 'DELETE' }
          );
          if (response.ok && !_isJsonResponse(response)) {
            return { status: 'unavailable' };
          }
          const payload = _isJsonResponse(response) ? await _safeReadJsonResponse(response) : null;

          if (response.ok) {
            const payloadRecord = _isPlainObject(payload) ? payload : null;
            return {
              status: 'ok',
              snapshot: payloadRecord
                ? _normalizeSnapshotList(payloadRecord[listField], validateItem)
                : undefined,
            };
          }

          return _classifyMutationErrorResponse(response, payload, listField, validateItem, false);
        } catch (networkError) {
          return {
            status: 'transient-error',
            message: networkError instanceof Error ? networkError.message : 'Network error',
          };
        }
      }

      if (!operation.item) {
        return { status: 'validation-error', message: missingItemMessage };
      }

      const { createdAt, updatedAt, ...itemBase } = operation.item;
      const serializedItem = {
        ...itemBase,
        ...(createdAt?.trim() ? { createdAt } : {}),
        ...(updatedAt?.trim() ? { updatedAt } : {}),
      };

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug,
            [itemField]: serializedItem,
            operation: operation.type,
          }),
        });

        if (response.ok && !_isJsonResponse(response)) {
          return { status: 'unavailable' };
        }

        const payload = _isJsonResponse(response) ? await _safeReadJsonResponse(response) : null;
        const payloadRecord = _isPlainObject(payload) ? payload : null;

        if (response.ok) {
          return {
            status: 'ok',
            item: payloadRecord ? (validateItem(payloadRecord[itemField]) ?? undefined) : undefined,
            snapshot: payloadRecord
              ? _normalizeSnapshotList(payloadRecord[listField], validateItem)
              : undefined,
          };
        }

        return _classifyMutationErrorResponse(response, payload, listField, validateItem, true);
      } catch (networkError) {
        return {
          status: 'transient-error',
          message: networkError instanceof Error ? networkError.message : 'Network error',
        };
      }
    },
  };
}

export type EnqueueOutcome<TItem> =
  { ok: true; operation: PendingOperation<TItem> } | { ok: false; error: string };

const DEFAULT_BASE_RETRY_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_MAX_AUTO_RETRIES = 4;

function _defaultGenerateOpId(): string {
  const timestamp = Date.now().toString(36);
  const randomSuffix = Math.random().toString(36).slice(2, 9);
  return `op_${timestamp}_${randomSuffix}`;
}

function _isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Replaces rejected changes with later corrections or deletions for the same item. */
function _supersedeRejectedOperations<TItem>(
  operations: PendingOperation<TItem>[]
): PendingOperation<TItem>[] {
  let resultQueue: PendingOperation<TItem>[] = [];
  for (const operation of operations) {
    let nextOperation = operation;
    if (!operation.rejectionMessage) {
      const replacesRejectedCreate = resultQueue.some(
        (previous) =>
          previous.itemId === operation.itemId &&
          previous.type === 'create' &&
          previous.rejectionMessage
      );
      resultQueue = resultQueue.filter(
        (previous) => previous.itemId !== operation.itemId || !previous.rejectionMessage
      );
      if (replacesRejectedCreate && operation.type === 'update') {
        nextOperation = { ...operation, type: 'create' };
      }
    }
    resultQueue.push(nextOperation);
  }
  return resultQueue;
}

/**
 * Replays pending create, update, and delete operations over a confirmed server snapshot.
 */
export function applyPendingOperations<TItem>(
  confirmedItems: readonly TItem[],
  pendingOperations: readonly PendingOperation<TItem>[],
  getItemId: (item: TItem) => string
): TItem[] {
  const resultList: TItem[] = confirmedItems.map((item) => ({ ...item }));

  for (const operation of pendingOperations) {
    if (operation.type === 'delete') {
      for (let index = resultList.length - 1; index >= 0; index--) {
        if (getItemId(resultList[index]) === operation.itemId) {
          resultList.splice(index, 1);
        }
      }
      continue;
    }

    if (!operation.item) continue;
    const itemId = getItemId(operation.item);
    const existingIndex = resultList.findIndex((item) => getItemId(item) === itemId);

    if (operation.type === 'update') {
      if (existingIndex >= 0) {
        resultList[existingIndex] = { ...operation.item };
      }
    } else if (existingIndex >= 0) {
      resultList[existingIndex] = { ...operation.item };
    } else {
      resultList.push({ ...operation.item });
    }
  }

  return resultList;
}

function _applyConfirmedMutation<TItem>(
  confirmedItems: readonly TItem[],
  operation: PendingOperation<TItem>,
  getItemId: (item: TItem) => string,
  serverItem?: TItem
): TItem[] {
  const nextItems = confirmedItems.map((item) => ({ ...item }));

  if (operation.type === 'delete') {
    return nextItems.filter((item) => getItemId(item) !== operation.itemId);
  }

  const authoritativeItem = serverItem ?? operation.item;
  if (!authoritativeItem) {
    return nextItems;
  }

  const itemId = getItemId(authoritativeItem);
  const existingIndex = nextItems.findIndex((item) => getItemId(item) === itemId);
  if (existingIndex >= 0) {
    nextItems[existingIndex] = { ...authoritativeItem };
  } else {
    nextItems.push({ ...authoritativeItem });
  }
  return nextItems;
}

/**
 * Coordinates durable local snapshots, pending operation queues, server reconciliation,
 * backoff retries, and cross-tab synchronization for an arbitrary scoped item list.
 */
export class PersistenceController<TItem> {
  private readonly scopeKey: string;
  private readonly cacheStorageKey: string;
  private readonly pendingStorageKey: string;
  private readonly getItemId: (item: TItem) => string;
  private readonly validateItem: (raw: unknown) => TItem | null;
  private readonly validateMutationItem?: (item: TItem) => string | null;
  private readonly withItemId?: (item: TItem, id: string) => TItem;
  private readonly findCanonicalItem?: (
    operationItem: TItem,
    confirmedItems: readonly TItem[]
  ) => TItem | undefined;
  private readonly onItemIdReconciled?: (previousId: string, canonicalId: string) => void;
  private readonly api: PersistenceApiAdapter<TItem>;
  private readonly storage: PersistenceStorageAdapter | null;
  private readonly eventTarget: PersistenceEventTarget | null;
  private readonly lockManager: PersistenceLockManager | null;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxAutoRetries: number;
  private readonly generateOpId: () => string;
  private readonly now: () => string;
  private readonly onStateChange?: (items: TItem[], status: PersistenceStatus) => void;

  private confirmedItems: TItem[] = [];
  private pendingOperations: PendingOperation<TItem>[] = [];
  private visibleItems: TItem[] = [];
  private status: PersistenceStatus = {
    kind: 'confirmed',
    pendingCount: 0,
    message: '',
    canRetry: false,
  };

  private mutationGeneration = 0;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFlushPromise: Promise<void> | null = null;
  private flushRequestedWhileActive = false;
  private statusFromTransientError = false;
  private initialized = false;
  private destroyed = false;

  private readonly storageEventHandler: (event: unknown) => void;
  private readonly onlineEventHandler: () => void;

  constructor(options: PersistenceControllerOptions<TItem>) {
    this.scopeKey = options.scopeKey;
    this.cacheStorageKey = options.cacheStorageKey;
    this.pendingStorageKey = options.pendingStorageKey;
    this.getItemId = options.getItemId;
    this.validateItem = options.validateItem;
    this.validateMutationItem = options.validateMutationItem;
    this.withItemId = options.withItemId;
    this.findCanonicalItem = options.findCanonicalItem;
    this.onItemIdReconciled = options.onItemIdReconciled;
    this.api = options.api;
    this.lockManager =
      options.lockManager !== undefined
        ? options.lockManager
        : typeof window !== 'undefined'
          ? (window.navigator?.locks ?? null)
          : null;
    this.storage =
      options.storage !== undefined
        ? options.storage
        : typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null;
    this.eventTarget =
      options.eventTarget !== undefined
        ? options.eventTarget
        : typeof window !== 'undefined'
          ? (window as unknown as PersistenceEventTarget)
          : null;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.maxAutoRetries = options.maxAutoRetries ?? DEFAULT_MAX_AUTO_RETRIES;
    this.generateOpId = options.generateOpId ?? _defaultGenerateOpId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.onStateChange = options.onStateChange;

    this.storageEventHandler = (event: unknown) => {
      this._handleStorageEvent(event);
    };
    this.onlineEventHandler = () => {
      if (this.destroyed) return;
      if (
        this.pendingOperations.length > 0 ||
        this.status.kind === 'sync-error' ||
        this.status.kind === 'local-only'
      ) {
        void this.retry();
      }
    };
  }

  public getVisibleItems(): TItem[] {
    return this.visibleItems.map((item) => ({ ...item }));
  }

  public getConfirmedItems(): TItem[] {
    return this.confirmedItems.map((item) => ({ ...item }));
  }

  public getPendingOperations(): PendingOperation<TItem>[] {
    return this.pendingOperations.map((operation) => ({
      ...operation,
      item: operation.item ? { ...operation.item } : undefined,
    }));
  }

  public getStatus(): PersistenceStatus {
    return { ...this.status };
  }

  /**
   * Loads durable state from browser storage, attaches cross-tab/online listeners,
   * flushes any queued operations, and refreshes the confirmed server snapshot.
   */
  public async init(): Promise<void> {
    if (this.destroyed) return;

    if (!this.initialized) {
      this.initialized = true;
      if (this.eventTarget) {
        this.eventTarget.addEventListener('storage', this.storageEventHandler);
        this.eventTarget.addEventListener('online', this.onlineEventHandler);
      }
    }

    const storageLoadOk = this._reloadFromStorage();
    if (!storageLoadOk) {
      return;
    }

    this._recomputeVisibleState(
      this.pendingOperations.length > 0
        ? this._buildPendingStatus(this.pendingOperations.length)
        : { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false }
    );

    const hasSyncableOperations = this.pendingOperations.some(
      (operation) => !operation.rejectionMessage
    );
    if (hasSyncableOperations) {
      await this.flushQueue();
    }

    if (
      !this.destroyed &&
      !this.pendingOperations.some((operation) => !operation.rejectionMessage) &&
      this.status.kind !== 'local-only'
    ) {
      await this.refresh();
    }
  }

  /**
   * Tears down event listeners and retry timers.
   */
  public destroy(): void {
    this.destroyed = true;
    this.flushRequestedWhileActive = false;
    this._clearRetryTimer();
    if (this.initialized && this.eventTarget) {
      this.eventTarget.removeEventListener('storage', this.storageEventHandler);
      this.eventTarget.removeEventListener('online', this.onlineEventHandler);
    }
  }

  public enqueueCreate(item: TItem): EnqueueOutcome<TItem> {
    return this._enqueueOperation({
      opId: this.generateOpId(),
      type: 'create',
      itemId: this.getItemId(item),
      item: { ...item },
      queuedAt: this.now(),
    });
  }

  public enqueueUpdate(item: TItem): EnqueueOutcome<TItem> {
    return this._enqueueOperation({
      opId: this.generateOpId(),
      type: 'update',
      itemId: this.getItemId(item),
      item: { ...item },
      queuedAt: this.now(),
    });
  }

  public enqueueDelete(itemId: string): EnqueueOutcome<TItem> {
    return this._enqueueOperation({
      opId: this.generateOpId(),
      type: 'delete',
      itemId,
      queuedAt: this.now(),
    });
  }

  /**
   * Flushes queued operations strictly one at a time in FIFO order.
   */
  public flushQueue(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (this.activeFlushPromise) {
      this.flushRequestedWhileActive = true;
      return this.activeFlushPromise;
    }
    if (!this.lockManager) {
      this._recomputeVisibleState({
        kind: 'local-only',
        pendingCount: this.pendingOperations.length,
        message:
          'Saved in this browser. Open the reader on localhost or HTTPS to sync safely across tabs.',
        canRetry: true,
      });
      return Promise.resolve();
    }

    let stoppedOnStorageOrLockError = false;
    const runFlush = async (): Promise<void> => {
      // Another tab may have drained the queue while we waited for the origin-wide lock.
      if (this.destroyed || !this._reloadFromStorage()) {
        if (!this.destroyed) {
          stoppedOnStorageOrLockError = true;
        }
        this.flushRequestedWhileActive = false;
        return;
      }
      this._recomputeVisibleState(this._buildPendingStatus(this.pendingOperations.length));
      while (!this.destroyed) {
        this._reloadPendingFromStorageBestEffort();
        const currentOperation = this.pendingOperations.find(
          (operation) => !operation.rejectionMessage
        );
        if (!currentOperation) {
          this._recomputeVisibleState(this._buildPendingStatus(this.pendingOperations.length));
          break;
        }

        let mutationResult: ApiMutationResult<TItem>;
        try {
          mutationResult = await this.api.sendOperation(this.scopeKey, {
            ...currentOperation,
            item: currentOperation.item ? { ...currentOperation.item } : undefined,
          });
        } catch (unexpectedError) {
          mutationResult = {
            status: 'transient-error',
            message:
              unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError),
          };
        }

        if (this.destroyed) return;

        if (mutationResult.status === 'ok') {
          this.retryAttempt = 0;
          this._clearRetryTimer();
          this.mutationGeneration += 1;

          const updatedConfirmed = mutationResult.snapshot
            ? this._validateItemArray(mutationResult.snapshot)
            : _applyConfirmedMutation(
                this.confirmedItems,
                currentOperation,
                this.getItemId,
                mutationResult.item
              );

          if (!this._writeConfirmedToStorage(updatedConfirmed)) {
            stoppedOnStorageOrLockError = true;
            this.flushRequestedWhileActive = false;
            return;
          }

          let remappedId: { previousId: string; canonicalId: string } | undefined;
          const remainingOperations = this._updatePendingInStorage((latestQueue) => {
            const withoutAcknowledged = latestQueue.filter(
              (operation) => operation.opId !== currentOperation.opId
            );
            if (!this.withItemId || currentOperation.type !== 'create') {
              return withoutAcknowledged;
            }
            const canonicalItem =
              mutationResult.item ??
              (currentOperation.item && this.findCanonicalItem
                ? this.findCanonicalItem(currentOperation.item, updatedConfirmed)
                : undefined);
            const canonicalId = canonicalItem ? this.getItemId(canonicalItem) : undefined;
            if (!canonicalId || canonicalId === currentOperation.itemId) {
              return withoutAcknowledged;
            }
            remappedId = { previousId: currentOperation.itemId, canonicalId };
            const withItemId = this.withItemId;
            return withoutAcknowledged.map((pendingOp) =>
              pendingOp.itemId === currentOperation.itemId
                ? {
                    ...pendingOp,
                    itemId: canonicalId,
                    ...(pendingOp.item ? { item: withItemId(pendingOp.item, canonicalId) } : {}),
                  }
                : pendingOp
            );
          });
          if (remainingOperations === null) {
            stoppedOnStorageOrLockError = true;
            this.flushRequestedWhileActive = false;
            return;
          }

          this.confirmedItems = updatedConfirmed;
          this.pendingOperations = remainingOperations;
          if (remappedId && remappedId.previousId !== remappedId.canonicalId) {
            this.onItemIdReconciled?.(remappedId.previousId, remappedId.canonicalId);
          }
          const nextStatus: PersistenceStatus =
            remainingOperations.length > 0
              ? this._buildPendingStatus(remainingOperations.length)
              : { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false };
          this._recomputeVisibleState(nextStatus);
          continue;
        }

        if (mutationResult.status === 'obsolete') {
          this.retryAttempt = 0;
          this._clearRetryTimer();
          this.mutationGeneration += 1;

          const remainingOperations = this._removeOperationFromStorage(currentOperation.opId);
          if (remainingOperations === null) {
            stoppedOnStorageOrLockError = true;
            this.flushRequestedWhileActive = false;
            return;
          }
          this.pendingOperations = remainingOperations;

          if (mutationResult.snapshot) {
            const validatedSnapshot = this._validateItemArray(mutationResult.snapshot);
            if (!this._writeConfirmedToStorage(validatedSnapshot)) {
              stoppedOnStorageOrLockError = true;
              this.flushRequestedWhileActive = false;
              return;
            }
            this.confirmedItems = validatedSnapshot;
          } else if (
            !remainingOperations.some((pendingOp) => pendingOp.itemId === currentOperation.itemId)
          ) {
            const filteredConfirmed = this.confirmedItems.filter(
              (item) => this.getItemId(item) !== currentOperation.itemId
            );
            if (!this._writeConfirmedToStorage(filteredConfirmed)) {
              stoppedOnStorageOrLockError = true;
              this.flushRequestedWhileActive = false;
              return;
            }
            this.confirmedItems = filteredConfirmed;
          }

          const nextStatus: PersistenceStatus =
            remainingOperations.length > 0
              ? this._buildPendingStatus(remainingOperations.length)
              : { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false };
          this._recomputeVisibleState(nextStatus);

          if (!mutationResult.snapshot && remainingOperations.length === 0) {
            await this.refresh();
          }
          continue;
        }

        if (mutationResult.status === 'unavailable') {
          this._clearRetryTimer();
          this.flushRequestedWhileActive = false;
          this._recomputeVisibleState({
            kind: 'local-only',
            pendingCount: this.pendingOperations.length,
            message:
              mutationResult.message ||
              `Saved in this browser (${this.pendingOperations.length} pending sync). Export to keep a backup.`,
            canRetry: true,
          });
          break;
        }

        if (mutationResult.status === 'validation-error') {
          this._clearRetryTimer();
          const nextQueue = this._updatePendingInStorage((queue) =>
            _supersedeRejectedOperations(
              queue.map((operation) =>
                operation.opId === currentOperation.opId
                  ? { ...operation, rejectionMessage: mutationResult.message }
                  : operation
              )
            )
          );
          if (nextQueue === null) {
            stoppedOnStorageOrLockError = true;
            this.flushRequestedWhileActive = false;
            return;
          }
          this.pendingOperations = nextQueue;
          this._recomputeVisibleState(this._buildPendingStatus(nextQueue.length));
          continue;
        }

        // transient-error
        this.retryAttempt += 1;
        this.flushRequestedWhileActive = false;
        this._recomputeVisibleState(
          {
            kind: 'sync-error',
            pendingCount: this.pendingOperations.length,
            message: `Could not sync ${this.pendingOperations.length} pending change${this.pendingOperations.length === 1 ? '' : 's'}.`,
            canRetry: true,
            lastError: mutationResult.message,
          },
          true
        );

        if (this.retryAttempt <= this.maxAutoRetries) {
          const exponentialDelayMs = Math.min(
            this.maxRetryDelayMs,
            this.baseRetryDelayMs * 2 ** (this.retryAttempt - 1)
          );
          this._clearRetryTimer();
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.destroyed) {
              void this.flushQueue();
            }
          }, exponentialDelayMs);
        }
        break;
      }
    };

    const lockName = JSON.stringify([this.cacheStorageKey, this.pendingStorageKey, this.scopeKey]);
    const lockPromise = this.lockManager.request(lockName, runFlush).catch((lockError: unknown) => {
      stoppedOnStorageOrLockError = true;
      this.flushRequestedWhileActive = false;
      const errorMessage = lockError instanceof Error ? lockError.message : String(lockError);
      this._recomputeVisibleState(
        {
          kind: 'sync-error',
          pendingCount: this.pendingOperations.length,
          message: 'Could not coordinate sync across tabs.',
          canRetry: true,
          lastError: errorMessage,
        },
        true
      );
    });

    const flushExecution: Promise<void> = lockPromise.then(() => {
      if (this.activeFlushPromise === flushExecution) {
        this.activeFlushPromise = null;
      }
      const shouldReflush = this.flushRequestedWhileActive;
      this.flushRequestedWhileActive = false;
      if (
        !this.destroyed &&
        shouldReflush &&
        !stoppedOnStorageOrLockError &&
        this.pendingOperations.some((operation) => !operation.rejectionMessage)
      ) {
        return this.flushQueue();
      }
      return undefined;
    });
    this.activeFlushPromise = flushExecution;
    return flushExecution;
  }

  /**
   * Fetches the authoritative snapshot from the server unless superseded by newer mutations.
   */
  public async refresh(): Promise<void> {
    if (this.destroyed) return;

    const requestGeneration = this.mutationGeneration;
    let fetchResult: ApiFetchResult<TItem>;
    try {
      fetchResult = await this.api.fetchSnapshot(this.scopeKey);
    } catch (unexpectedError) {
      fetchResult = {
        status: 'error',
        message:
          unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError),
      };
    }

    if (this.destroyed || this.mutationGeneration !== requestGeneration) {
      return;
    }

    if (fetchResult.status === 'ok') {
      const authoritativeItems = this._validateItemArray(fetchResult.items);
      if (!this._writeConfirmedToStorage(authoritativeItems)) {
        return;
      }
      this.confirmedItems = authoritativeItems;
      this._reloadPendingFromStorageBestEffort();

      const nextStatus: PersistenceStatus =
        this.pendingOperations.length > 0
          ? this._buildPendingStatus(this.pendingOperations.length)
          : { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false };
      this._recomputeVisibleState(nextStatus);
      return;
    }

    if (fetchResult.status === 'unavailable') {
      this._recomputeVisibleState({
        kind: 'local-only',
        pendingCount: this.pendingOperations.length,
        message:
          fetchResult.message ||
          (this.pendingOperations.length > 0
            ? `Saved in this browser (${this.pendingOperations.length} pending sync).`
            : 'Saved in this browser. Start the dev server to sync to disk.'),
        canRetry: true,
      });
      return;
    }

    if (this.pendingOperations.length > 0 || this.confirmedItems.length > 0) {
      this._recomputeVisibleState(
        {
          kind: 'sync-error',
          pendingCount: this.pendingOperations.length,
          message: 'Could not reach sync server.',
          canRetry: true,
          lastError: fetchResult.message,
        },
        true
      );
    }
  }

  /**
   * Clears automatic backoff timers and retries queued sync + snapshot reconciliation immediately.
   */
  public async retry(): Promise<void> {
    if (this.destroyed) return;
    this._clearRetryTimer();
    this.retryAttempt = 0;

    this._reloadPendingFromStorageBestEffort();
    const hasSyncableOperations = this.pendingOperations.some(
      (operation) => !operation.rejectionMessage
    );
    if (hasSyncableOperations) {
      this._recomputeVisibleState(this._buildPendingStatus(this.pendingOperations.length));
      await this.flushQueue();
    }

    if (
      !this.destroyed &&
      !this.pendingOperations.some((operation) => !operation.rejectionMessage)
    ) {
      await this.refresh();
    }
  }

  private _buildPendingStatus(pendingCount: number): PersistenceStatus {
    const rejectedOperation = this.pendingOperations.find(
      (operation) => operation.rejectionMessage
    );
    if (rejectedOperation) {
      return {
        kind: 'sync-error',
        pendingCount,
        message: `Could not sync change: ${rejectedOperation.rejectionMessage}. Edit or delete the affected item.`,
        canRetry: this.pendingOperations.some((operation) => !operation.rejectionMessage),
        lastError: rejectedOperation.rejectionMessage,
      };
    }
    if (pendingCount === 0) {
      return { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false };
    }
    return {
      kind: 'pending',
      pendingCount,
      message: `Saving ${pendingCount} change${pendingCount === 1 ? '' : 's'}…`,
      canRetry: true,
    };
  }

  private _enqueueOperation(operation: PendingOperation<TItem>): EnqueueOutcome<TItem> {
    const validationError = operation.item ? this.validateMutationItem?.(operation.item) : null;
    if (validationError) {
      this._recomputeVisibleState({
        kind: 'sync-error',
        pendingCount: this.pendingOperations.length,
        message: `Could not save change: ${validationError}`,
        canRetry: this.pendingOperations.some((pending) => !pending.rejectionMessage),
        lastError: validationError,
      });
      return { ok: false, error: validationError };
    }
    this._clearRetryTimer();
    this.retryAttempt = 0;

    if (!this.storage) {
      const errorMessage = 'Browser storage is unavailable; cannot durably save change.';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: errorMessage,
        canRetry: false,
        lastError: errorMessage,
      });
      return { ok: false, error: errorMessage };
    }

    let pendingRecord: Record<string, PendingOperation<TItem>[]>;
    try {
      pendingRecord = this._readPendingMapOrThrow();
    } catch (readError) {
      const errorMessage =
        readError instanceof Error ? readError.message : 'Failed to read browser storage';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: `Browser storage error: ${errorMessage}`,
        canRetry: false,
        lastError: errorMessage,
      });
      return { ok: false, error: errorMessage };
    }

    const previousScopeQueue = Array.isArray(pendingRecord[this.scopeKey])
      ? [...pendingRecord[this.scopeKey]]
      : [];
    const currentScopeQueue = _supersedeRejectedOperations([...previousScopeQueue, operation]);
    pendingRecord[this.scopeKey] = currentScopeQueue;

    try {
      this.storage.setItem(this.pendingStorageKey, JSON.stringify(pendingRecord));
    } catch (writeError) {
      const errorMessage =
        writeError instanceof Error ? writeError.message : 'Failed to write browser storage';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: `Could not save change in browser storage: ${errorMessage}`,
        canRetry: false,
        lastError: errorMessage,
      });
      return { ok: false, error: errorMessage };
    }

    this.mutationGeneration += 1;
    this.pendingOperations = currentScopeQueue;
    this._recomputeVisibleState(this._buildPendingStatus(currentScopeQueue.length));

    void this.flushQueue();
    return {
      ok: true,
      operation: currentScopeQueue.find((pending) => pending.opId === operation.opId) ?? operation,
    };
  }

  private _reloadFromStorage(): boolean {
    if (!this.storage) {
      this.confirmedItems = [];
      this.pendingOperations = [];
      return true;
    }

    try {
      const confirmedMap = this._readConfirmedMapOrThrow();
      const pendingMap = this._readPendingMapOrThrow();
      this.confirmedItems = confirmedMap[this.scopeKey] ?? [];
      this.pendingOperations = pendingMap[this.scopeKey] ?? [];
      return true;
    } catch (storageError) {
      const errorMessage =
        storageError instanceof Error ? storageError.message : 'Browser storage access failed';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: `Browser storage error: ${errorMessage}`,
        canRetry: false,
        lastError: errorMessage,
      });
      return false;
    }
  }

  private _reloadPendingFromStorageBestEffort(): void {
    if (!this.storage) return;
    try {
      const pendingMap = this._readPendingMapOrThrow();
      this.pendingOperations = pendingMap[this.scopeKey] ?? [];
    } catch {
      // Preserve in-memory queue if storage temporarily fails to read.
    }
  }

  private _writeConfirmedToStorage(items: TItem[]): boolean {
    if (!this.storage) return true;
    try {
      const confirmedMap = this._readConfirmedMapOrThrow();
      if (items.length === 0) {
        delete confirmedMap[this.scopeKey];
      } else {
        confirmedMap[this.scopeKey] = items;
      }
      this.storage.setItem(this.cacheStorageKey, JSON.stringify(confirmedMap));
      return true;
    } catch (storageError) {
      const errorMessage =
        storageError instanceof Error ? storageError.message : 'Failed to update confirmed cache';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: `Browser storage error: ${errorMessage}`,
        canRetry: false,
        lastError: errorMessage,
      });
      return false;
    }
  }

  private _removeOperationFromStorage(opId: string): PendingOperation<TItem>[] | null {
    return this._updatePendingInStorage((queue) =>
      queue.filter((operation) => operation.opId !== opId)
    );
  }

  private _updatePendingInStorage(
    updateQueue: (queue: PendingOperation<TItem>[]) => PendingOperation<TItem>[]
  ): PendingOperation<TItem>[] | null {
    if (!this.storage) {
      return updateQueue(this.pendingOperations);
    }

    try {
      const pendingMap = this._readPendingMapOrThrow();
      const currentScopeQueue = pendingMap[this.scopeKey] ?? [];
      const remainingQueue = updateQueue(currentScopeQueue);
      if (remainingQueue.length === 0) {
        delete pendingMap[this.scopeKey];
      } else {
        pendingMap[this.scopeKey] = remainingQueue;
      }
      this.storage.setItem(this.pendingStorageKey, JSON.stringify(pendingMap));
      return remainingQueue;
    } catch (storageError) {
      const errorMessage =
        storageError instanceof Error ? storageError.message : 'Failed to update pending queue';
      this._recomputeVisibleState({
        kind: 'storage-error',
        pendingCount: this.pendingOperations.length,
        message: `Browser storage error: ${errorMessage}`,
        canRetry: false,
        lastError: errorMessage,
      });
      return null;
    }
  }

  private _readStorageRecordOrThrow(storageKey: string): Record<string, unknown> | null {
    if (!this.storage) return null;
    const rawValue = this.storage.getItem(storageKey);
    if (rawValue === null || rawValue.trim().length === 0) {
      return null;
    }

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(rawValue) as unknown;
    } catch (parseError) {
      const errorDetail = parseError instanceof Error ? parseError.message : String(parseError);
      throw new Error(`Corrupted JSON in browser storage key "${storageKey}": ${errorDetail}`);
    }
    if (!_isPlainObject(parsedValue)) {
      throw new Error(`Invalid JSON object in browser storage key "${storageKey}"`);
    }
    return parsedValue;
  }

  private _readConfirmedMapOrThrow(): Record<string, TItem[]> {
    const parsedValue = this._readStorageRecordOrThrow(this.cacheStorageKey);
    if (!parsedValue) return {};

    const resultMap: Record<string, TItem[]> = {};
    for (const [scopeKey, rawItems] of Object.entries(parsedValue)) {
      if (Array.isArray(rawItems)) {
        resultMap[scopeKey] = this._validateItemArray(rawItems);
      }
    }
    return resultMap;
  }

  private _readPendingMapOrThrow(): Record<string, PendingOperation<TItem>[]> {
    const parsedValue = this._readStorageRecordOrThrow(this.pendingStorageKey);
    if (!parsedValue) return {};

    const resultMap: Record<string, PendingOperation<TItem>[]> = {};
    for (const [scopeKey, rawQueue] of Object.entries(parsedValue)) {
      if (!Array.isArray(rawQueue)) continue;
      const validOperations: PendingOperation<TItem>[] = [];
      for (const candidate of rawQueue) {
        if (!_isPlainObject(candidate)) continue;
        const { opId, type, itemId, item, queuedAt, rejectionMessage } = candidate;
        const rejection =
          typeof rejectionMessage === 'string' && rejectionMessage ? { rejectionMessage } : {};
        if (
          typeof opId !== 'string' ||
          !opId ||
          (type !== 'create' && type !== 'update' && type !== 'delete') ||
          typeof itemId !== 'string' ||
          !itemId ||
          typeof queuedAt !== 'string'
        ) {
          continue;
        }
        if (type === 'delete') {
          validOperations.push({ opId, type, itemId, queuedAt, ...rejection });
        } else {
          const validItem = this.validateItem(item);
          if (validItem) {
            validOperations.push({ opId, type, itemId, item: validItem, queuedAt, ...rejection });
          }
        }
      }
      if (validOperations.length > 0) {
        resultMap[scopeKey] = validOperations;
      }
    }
    return resultMap;
  }

  private _validateItemArray(rawList: unknown[]): TItem[] {
    const validItems: TItem[] = [];
    for (const candidate of rawList) {
      const validItem = this.validateItem(candidate);
      if (validItem) {
        validItems.push(validItem);
      }
    }
    return validItems;
  }

  private _recomputeVisibleState(
    nextStatus: PersistenceStatus,
    isTransientSyncError = false
  ): void {
    this.statusFromTransientError = isTransientSyncError;
    this.visibleItems = applyPendingOperations(
      this.confirmedItems,
      this.pendingOperations,
      this.getItemId
    );
    this.status = nextStatus;
    this.onStateChange?.(this.getVisibleItems(), { ...this.status });
  }

  private _handleStorageEvent(event: unknown): void {
    if (this.destroyed || !this.storage) return;
    const storageKey =
      _isPlainObject(event) && (typeof event.key === 'string' || event.key === null)
        ? event.key
        : null;

    if (
      storageKey !== null &&
      storageKey !== this.cacheStorageKey &&
      storageKey !== this.pendingStorageKey
    ) {
      return;
    }

    this.mutationGeneration += 1;
    if (!this._reloadFromStorage()) {
      return;
    }

    let nextStatus: PersistenceStatus;
    let nextIsTransientSyncError = false;
    if (this.pendingOperations.length > 0) {
      const hasRejectedOperation = this.pendingOperations.some((operation) =>
        Boolean(operation.rejectionMessage)
      );
      if (hasRejectedOperation) {
        nextStatus = this._buildPendingStatus(this.pendingOperations.length);
      } else if (this.status.kind === 'local-only') {
        nextStatus = {
          kind: 'local-only',
          pendingCount: this.pendingOperations.length,
          message: !this.lockManager
            ? 'Saved in this browser. Open the reader on localhost or HTTPS to sync safely across tabs.'
            : `Saved in this browser (${this.pendingOperations.length} pending sync). Export to keep a backup.`,
          canRetry: true,
        };
      } else if (this.status.kind === 'sync-error' && this.statusFromTransientError) {
        nextIsTransientSyncError = true;
        nextStatus = {
          kind: 'sync-error',
          pendingCount: this.pendingOperations.length,
          message: `Could not sync ${this.pendingOperations.length} pending change${this.pendingOperations.length === 1 ? '' : 's'}.`,
          canRetry: true,
          lastError: this.status.lastError,
        };
      } else {
        nextStatus = this._buildPendingStatus(this.pendingOperations.length);
      }
    } else {
      nextStatus = { kind: 'confirmed', pendingCount: 0, message: '', canRetry: false };
    }

    this._recomputeVisibleState(nextStatus, nextIsTransientSyncError);
  }

  private _clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
