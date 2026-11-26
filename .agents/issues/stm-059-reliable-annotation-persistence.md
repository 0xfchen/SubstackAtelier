# Reliable Annotation Persistence

## Problem Description

Highlights and notes share a browser controller and server plugin. The current persistence flow can lose edits or bring back deleted annotations. [Browser controller](../../reader/src/scripts/annotations.ts) · [Server plugin](../../reader/src/server/plugins/annotations.ts)

- Each server mutation reads and rewrites the entire `content/annotations.json` file independently. Concurrent requests can overwrite each other’s changes, even across articles. A failed direct write can leave a partial file.
- The server treats every file read error as an empty record, including invalid JSON and permission errors. The next write can replace existing data with an incomplete record.
- The browser updates the cache and interface before sending a request. If the request fails, the controller ignores the result. It leaves no pending operation to retry and shows no pending status.
- On load, the browser merges local and server items by ID and timestamp, keeping items that appear on only one side. A stale cache or a failed server deletion can therefore bring back a deleted annotation.
- The browser lacks separate records for confirmed server data, unsynchronized edits, and requested deletions. The existing `pendingSelection` field only captures selected article text.

If you delete a highlight while the API is unavailable, the browser removes it from its cache and the server keeps its copy. When the browser fetches the server copy on a later reload, the highlight can reappear. Two simultaneous saves can both report success and still leave only one change on disk.

## Proposed Solution / Root Cause

### 1. Shared Server File Store

Move annotation file writes to a shared store that serializes mutations and replaces the file atomically. [Shared server file store](../../reader/src/server/json-file-store.ts)

- Use one mutation queue per resolved file path. Every POST and DELETE for that file uses the same queue, regardless of article slug.
- Run the entire mutation in the queue. Read and validate the latest record, apply the change, and write a uniquely named temporary file in the same directory. Rename it over the destination before reporting success. Queuing the entire sequence prevents lost updates.
- After a failed task, let the queue continue and clean up temporary files. If the write or rename fails, preserve the previous file. Treat a missing file as empty. Return an error for malformed or unreadable existing data and leave the file intact.
- Validate stored records and incoming requests, including article slugs, annotation shape, IDs, colors, text, timestamps, and request body size. Put annotation-specific validation and mutation logic in the annotation adapter.
- Preserve the JSON format keyed by article, annotation IDs, quote selectors, colors, notes, timestamps, and endpoint paths. Continue to accept single-item and bulk payloads. Apply bulk changes to the latest record and preserve unrelated annotations for the article.
- Have the client identify each operation as a create, update, or delete. Apply updates only to existing items. Make repeated saves of the same ID and repeated deletes safe to retry. Return the saved records with server timestamps so the client can adopt them.
- The file store coordinates writes within one development server process. Coordination across processes and durability after power loss beyond atomic replacement are outside scope.

### 2. Shared Browser Persistence Controller

Create a typed controller that takes storage keys, validation, an API adapter, and identity handling from its caller. Isolate confirmed snapshots and pending queues by storage namespace. Keep the controller independent of the article DOM and annotation-specific display logic. [Shared browser persistence controller](../../reader/src/scripts/persistence.ts)

#### Store changes locally

- Keep the confirmed server snapshot in `substack_annotations_cache_v1` and the durable queue of pending creates, updates, and deletes in `substack_annotations_pending_v1`. Keep operation IDs and item IDs stable across retries.
- Write each operation to browser storage before reporting it saved. Then immediately display the confirmed snapshot with pending operations applied. A pending delete hides its item until the server acknowledges it. If storage fails, report that the browser could not save the change durably.

#### Send changes and refresh from the server

- Send queued operations one at a time in the order the user made them. A save followed by a delete must end in deletion after retry, even if the browser missed a successful response. Each acknowledgment clears only the operation with the matching ID, preserving newer edits to the same item.
- Retry on initialization, when connectivity returns, and when the user selects **Retry**. Use bounded backoff for transient failures and keep validation errors visible without retrying indefinitely.
- After a successful GET, replace `substack_annotations_cache_v1` with the authoritative snapshot from `content/annotations.json`. Apply pending operations in order. Use only that snapshot and the pending queue to rebuild visible state, and send only queued changes to the server.
- Coordinate refreshes with outgoing mutations or use request generations to reject stale snapshots. Preserve newer local actions and acknowledged server state when older responses arrive.
- If the server confirms that an update targets a deleted annotation, clear the obsolete operation and refresh the confirmed state. The item stays deleted, and the user sees no conflict dialog. If the user explicitly recreates it, assign a new annotation ID.
- Refresh confirmed and pending state across tabs through browser `storage` events. Drain each shared queue under an origin-scoped Web Lock and reload durable state after acquiring it, so a waiting tab cannot replay a create after another tab has deleted it. Lock names include both storage namespaces and the article slug; unrelated features and articles remain independent.
- If Web Locks are unavailable (for example, an insecure non-localhost origin), retain queued changes locally and explain that localhost or HTTPS is needed for safe synchronization. Do not send concurrent mutations without cross-tab coordination.
- Store validation rejections on the pending operation and skip them during synchronization, preserving the editable local annotation while allowing unrelated changes through. A later edit or delete supersedes rejected operations for the same annotation. Correcting a rejected create sends a new create, including when the correction was queued before rejection arrived.
- Share the API's note and highlight size limits with the browser. Reject oversized mutations before durable enqueueing, and limit the note textarea to 20,000 characters.

#### Show save status and support local use

- Expose confirmed, pending, local-only, storage error, and synchronization error states to the annotation controller. Keep the interface to lightweight status and **Retry**, and allow further edits and deletions while synchronization is pending.
- Save to disk through the development server. In preview or static builds, retain changes in the browser, show local-only status, and support export. Synchronize queued changes when the same origin and browser storage can reach the development server API again.

## Changes Made

| File | Planned change |
| :--- | :--- |
| [`reader/src/server/json-file-store.ts`](../../reader/src/server/json-file-store.ts) | Shared per-file mutation queue, validation hooks, temporary-file writes, and atomic replacement |
| [`reader/src/server/plugins/annotations.ts`](../../reader/src/server/plugins/annotations.ts) | Annotation adapter using the shared store, safe bulk upserts, validation, and canonical responses |
| [`reader/src/scripts/persistence.ts`](../../reader/src/scripts/persistence.ts) | Shared browser snapshots, durable pending operations, retries, reconciliation, and state reporting |
| [`reader/src/scripts/annotations.ts`](../../reader/src/scripts/annotations.ts) | Adopt the shared persistence controller and drive persistence status |
| [`reader/src/utils/annotation-limits.ts`](../../reader/src/utils/annotation-limits.ts) | Shared validation limits for browser mutations and the API |
| [`reader/src/components/AnnotationToolbar.astro`](../../reader/src/components/AnnotationToolbar.astro) | Enforce the shared note length limit on the textarea |
| [`reader/src/components/AnnotationsPanel.astro`](../../reader/src/components/AnnotationsPanel.astro) | Lightweight pending/error/local-only status and Retry |
| [`reader/src/styles/components/annotations.css`](../../reader/src/styles/components/annotations.css) | Styles for persistence status and Retry |
| [`reader/src/server/__tests__/json-file-store.test.ts`](../../reader/src/server/__tests__/json-file-store.test.ts) | Shared mutation concurrency and file-failure tests |
| [`reader/src/server/__tests__/annotations.test.ts`](../../reader/src/server/__tests__/annotations.test.ts) | Annotation API compatibility, validation, concurrent mutations, and retry behavior |
| [`reader/src/scripts/__tests__/persistence.test.ts`](../../reader/src/scripts/__tests__/persistence.test.ts) | Shared pending-operation, reconciliation, multi-client, and failure coverage |
| [`reader/src/scripts/__tests__/annotations.test.ts`](../../reader/src/scripts/__tests__/annotations.test.ts) | Integration, status handling, and editing/export regressions |

## Verification

Run these acceptance checks after implementation.

### Automated Checks

From the repository root, run the reader tests, linters, Astro checks, and production build.

```bash
cd reader
pnpm test
pnpm lint
pnpm lint:css
pnpm check
pnpm build
```

Use isolated temporary directories and fake browser storage and API responses. Write test data only to temporary files.

- Test simultaneous saves within and across articles, races between saves and deletes, and separate queues for different files. Check that bulk upserts preserve unrelated data, repeated saves and deletes are safe, and responses include canonical timestamps.
- Test malformed files and failures during reads, temporary writes, and replacement. Verify the original file survives, the store cleans up temporary files, failed requests receive no success acknowledgment, and the queue continues.
- Test offline creates, updates, and deletes across reloads. Cover lost acknowledgments, a save followed by a delete, a newer edit during an older request, and a stale GET after a mutation. Verify that the durable queue and visible state converge.
- Test confirmed deletions with stale browser caches and pending deletions with stale server snapshots. Verify that the server acknowledges an update to an already deleted item as obsolete, the browser drops it from the queue, and the item stays deleted without a conflict dialog.
- Use two tabs or clients with interleaved operations and `storage` events. Verify that a stale snapshot or acknowledgment cannot discard newer pending operations and that feature namespaces remain isolated.
- Check compatibility with existing annotation IDs, colors, notes, quote re-anchoring, counts, and Markdown exports.

### Manual Checks

1. Save a highlight, edit its note and color, and reload. After confirmation, check that the interface matches the file.
2. Disable the API, make several edits and deletions, and reload. Check that pending status is visible and the operations are still queued. Restore the API, select **Retry**, and verify the final file contents.
3. Delete a confirmed annotation in one tab. Reload another tab with a stale cache and verify that the annotation stays deleted. Make concurrent edits on different articles and check that both survive.
4. Check preview or static mode, blocked browser storage, and failed server writes. Verify that each case shows an accurate status and that recovery behaves as specified.
5. Update an annotation after another tab deletes it. Verify that the browser drops the obsolete update and the annotation stays deleted without a conflict dialog.
6. Use the status and **Retry** controls with the keyboard. Check that focus remains usable when the state changes.

Record results with the implementation.

### Results after review fixes

- `pnpm test`: passed all 307 tests in 21 files. Added regression coverage for overlapping cross-tab drains with a delayed create followed by delete, lock-release queue follow-ups, missing Web Locks, rejected creates across reloads, unrelated successful changes while a rejection remains, edit/delete recovery, corrections queued before rejection, oversized create/update input (`canRetry` preservation), cross-tab storage status synchronization, and snapshot refresh alongside rejected operations.
- `pnpm build`: passed; generated 1,249 pages and the Pagefind index.
- ESLint on the edited TypeScript and Astro files: passed with no errors. Full `pnpm lint` remains blocked by existing errors in unrelated pages, scripts, and tests.
- `pnpm lint:css`: blocked by 15 existing errors in unrelated styles and components; none are in the annotation files.
- `pnpm check`: blocked by the existing Astro checker dependency/runtime failure (`@emnapi/runtime`: `this.bridge.deleteEnv is not a function`).
- Direct strict TypeScript checking of the edited browser/server source files: passed. Added an explicit JSON response result type to the server mutation to resolve union inference between successful saves and obsolete updates.
- ESLint and Stylelint restricted to the edited annotation files: passed.
- Re-ran the delayed-create/deletion reproduction against the actual middleware with Node's native Web Locks manager and an isolated temporary file: only one create and one delete were sent; both the final annotations file and durable pending queue were empty.
- Manual browser checks above have not been run.
