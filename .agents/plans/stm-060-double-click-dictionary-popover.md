# Dictionary popover and vocabulary tracker

Add a Google Dictionary-inspired article dictionary that opens on a double-click and lets readers save words for review. Saved words receive a hand-drawn ink circle in the prose and appear in a dedicated Vocabulary drawer tab, with definitions and article context available for Markdown export.

## Goal and scope

The feature supports this reading workflow:

1. Double-click a single word in `#prose-content` to look up its definition, pronunciation, examples, and synonyms.
2. Save all meanings, or select individual definitions before saving.
3. Click a circled word to review or remove it. Use the Vocabulary drawer to review and export saved words.

Preserve highlighting through drag selections and multi-word or triple-click selections, including gestures inside existing marks. Synonym browsing is lookup-only; saving always refers to the original article occurrence.

Use the Free Dictionary API with Wiktionary fallback and a local lookup cache. Store vocabulary in `content/vocabulary.json`, separately from `content/annotations.json`. Under `pnpm dev`, the API synchronizes vocabulary to disk. Preview and static builds support local saving and export, show a local-only status, and retain pending changes for later synchronization.

### Implemented persistence foundation

STM-059 shipped in commit `4d191a0f`. Build on these existing interfaces:

| Existing implementation                              | Use in STM-060                                                                                              |
| :--------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `createJsonFileStore()` with `read()` and `mutate()` | Configure a vocabulary record validator and a separate file; reuse serialization and atomic replacement     |
| `PersistenceController<TItem>`                       | Create a separate vocabulary controller with its own confirmed and pending storage keys                     |
| `PersistenceApiAdapter<TItem>`                       | Implement `fetchSnapshot(scopeKey)` and `sendOperation(scopeKey, operation)` for vocabulary                 |
| `AnnotationManager._handlePersistenceStateChange()`  | Route item changes through the shared prose renderer; preserve status-only updates without rebuilding marks |
| Annotation status bar and Retry controls             | Preserve annotation status and add independent vocabulary status and Retry controls                         |

Canonical-ID reconciliation is additional STM-060 work. The existing controller accepts a canonical returned item, but does not rewrite pending operations that still reference its previous ID. Define that extension below rather than assuming an adapter hook already exists.

## Architecture and implementation order

`AnnotationManager` currently handles selection and highlight clicks through separate paths. It listens to `mouseup` and `touchend`, opens the toolbar from a highlight `click` handler, and skips selection handling when `activeAnnotationId` is set. A shared gesture router must coordinate these paths so an existing highlight cannot intercept a dictionary lookup.

Implement the feature in this order:

1. Configure the vocabulary model and persistence adapters, including the canonical-ID reconciliation extension.
2. Build the dictionary lookup, context capture, audio, and export service.
3. Add the popover and its session lifecycle.
4. Coordinate annotation and vocabulary rendering.
5. Route gestures through one controller.
6. Add drawer tabs and article navigation controls.

The diagram shows the main flow; the sections below define routing, request ownership, and persistence details:

```mermaid
flowchart TD
  Gesture["Shared gesture router"] --> Action{"Resolved action"}
  Action -->|"Drag / multi-word / triple-click"| Highlight["Cancel dictionary; open highlight toolbar"]
  Action -->|"Double-click word / activate saved word"| Lookup["Capture article anchor; open dictionary"]
  Action -->|"Outside click / Escape"| Dismiss["Dismiss overlay; cancel lookup"]
  Lookup --> Entry["Cache, then primary API, then fallback"]
  Entry --> Current{"Session and request still current?"}
  Current -->|"No"| Ignore["Ignore response"]
  Current -->|"Yes"| Render["Render entry or lookup status"]
  Render -->|"Browse synonym"| Synonym["Lookup-only view; retain article anchor"]
  Synonym -->|"Back"| Render
  Render -->|"Save article word"| Local["Store pending operation; update circle and counts"]
  Local --> Server["Serialized API mutation; atomic file replacement"]
  Server -->|"Acknowledged"| Confirm["Adopt canonical result; clear pending operation"]
  Server -->|"Failed / unavailable"| Pending["Keep local changes; show status and Retry"]
```

## Proposed changes

### 1. Vocabulary model and persistence

Create [`reader/src/server/plugins/vocabulary.ts`](../../reader/src/server/plugins/vocabulary.ts) and register `vocabularyApiPlugin()` in [`reader/astro.config.mjs`](../../reader/astro.config.mjs) alongside `annotationsApiPlugin()`:

#### Stored vocabulary

Key `content/vocabulary.json` by article slug (`<author>/posts/<slug>`):

```json
{
  "author/posts/example-article": [
    {
      "id": "voc_m1n2o3_abc12",
      "word": "epistemic",
      "surfaceText": "epistemic",
      "phonetic": "/ˌɛpɪˈstɛmɪk/",
      "audioUrl": "https://api.dictionaryapi.dev/media/pronunciations/en/epistemic-us.mp3",
      "meanings": [
        {
          "partOfSpeech": "adjective",
          "definitions": [
            {
              "definition": "Of or relating to knowledge or the degree of validation of knowledge.",
              "example": "Epistemic humility is essential in complex systems.",
              "synonyms": ["cognitive"]
            }
          ],
          "synonyms": ["cognitive"]
        }
      ],
      "contextSentence": "This creates an epistemic bottleneck across the organization.",
      "contextMatchStart": 16,
      "contextMatchEnd": 25,
      "prefix": "Notice how this creates an ",
      "suffix": " bottleneck across the organizat",
      "createdAt": "2026-11-13T20:00:00.000Z",
      "updatedAt": "2026-11-13T20:00:00.000Z"
    }
  ]
}
```

#### Vocabulary API

- `GET /api/vocabulary?slug=<slug>`: Returns saved vocabulary array for the post (or full record if `slug` is omitted).
- `POST /api/vocabulary`: Accept `{ slug, item, operation }`, where `operation` is `create` or `update`. Also support `{ slug, items }` as bulk upserts, preserving unrelated items. Return `{ ok: true, item, items }` for a single mutation and `{ ok: true, items }` for bulk changes, with canonical server timestamps.
- Retry creates by stable client-generated `id`. Saving the same occurrence (`surfaceText` + `prefix` + `suffix` within a slug) deduplicates to one canonical ID, which the client adopts. Separate occurrences of the same word remain separate vocabulary items.
- Apply updates only to existing items. If an item was deleted, return `404` with `{ obsolete: true, code: 'OBSOLETE_UPDATE', items }`; the adapter maps this to `status: 'obsolete'`. Ordinary saves enqueue creates; an explicit later re-creation uses a new client ID. Do not send bulk upserts for normal queue synchronization.
- `DELETE /api/vocabulary?slug=<slug>&id=<id>`: Idempotently remove a saved word and clean up empty slug keys. Return `{ ok: true, items }` with the article's remaining items; retrying an already-applied delete succeeds.

#### Shared persistence adapters

Create the server middleware by extracting the shared Connect/Vite middleware factory and validation primitives in [`reader/src/server/json-collection-middleware.ts`](../../reader/src/server/json-collection-middleware.ts), and refactoring [`reader/src/server/plugins/annotations.ts`](../../reader/src/server/plugins/annotations.ts) and [`reader/src/server/plugins/vocabulary.ts`](../../reader/src/server/plugins/vocabulary.ts) to share it:

- Expose `createJsonCollectionMiddleware()` plus shared slug, ID, ISO timestamp, plain-object, JSON body size, and JSON response helpers in [`reader/src/server/json-collection-middleware.ts`](../../reader/src/server/json-collection-middleware.ts).
- Resolve `getContentPath('vocabulary.json')` through [`reader/src/server/paths.ts`](../../reader/src/server/paths.ts). Expose a `createVocabularyMiddleware()` factory with injectable `filePath`, `maxBodyBytes`, `fileSystem`, and `now` options for isolated tests.
- Call `createJsonFileStore<VocabularyRecord>({ filePath, createEmpty, validate, fileSystem })`. Read through `store.read()`; perform occurrence deduplication and mutations inside `store.mutate()`, returning `{ next, result, shouldWrite }`.
- Reuse per-file serialization, atomic replacement, queue recovery, and safe handling of unreadable files. These guarantees cover one dev server process; do not promise coordination across server processes or add another mutation queue.
- Keep vocabulary-specific payload validation, occurrence deduplication, and canonical responses in the vocabulary adapter (`annotations.ts` retains its annotation-specific color/length validation and single-writer hooks). Validate slugs, IDs, stored and incoming item shapes, timestamps, and body size. Share vocabulary-specific limits between browser and server through [`reader/src/utils/vocabulary-limits.ts`](../../reader/src/utils/vocabulary-limits.ts); do not apply annotation note or quote limits to full context sentences and dictionary entries. Reject oversized data before enqueueing and return server validation errors without truncating stored/exported context.

Configure `PersistenceController<VocabularyItem>` with the existing options:

| Option                 | Vocabulary value                                                           |
| :--------------------- | :------------------------------------------------------------------------- |
| `scopeKey`             | Article slug                                                               |
| `cacheStorageKey`      | `substack_vocabulary_cache_v1` for confirmed snapshots                     |
| `pendingStorageKey`    | `substack_vocabulary_pending_v1` for durable creates, updates, and deletes |
| `getItemId`            | Saved item's `id`                                                          |
| `validateItem`         | Vocabulary validator returning an item or `null`                           |
| `validateMutationItem` | Shared vocabulary limit validation returning an error message or `null`    |
| `api`                  | Vocabulary `PersistenceApiAdapter<VocabularyItem>`                         |
| `onStateChange`        | Update vocabulary items, counts, and its separate `PersistenceStatus`      |

Keep both storage keys distinct from the dictionary lookup cache and the annotation namespaces. Each key stores records by article slug. Use `init()`, `enqueueCreate()` / `enqueueUpdate()` / `enqueueDelete()`, `retry()`, and `destroy()`; enqueueing already starts synchronization. Check `EnqueueOutcome.ok` before presenting a save as locally durable.

Preserve the controller's existing behavior:

- Serialize outgoing operations under its Web Lock, whose name includes both storage keys and the article slug. Reload durable state after acquiring the lock. Without Web Locks, keep changes local and show the existing localhost/HTTPS requirement; do not bypass the lock to synchronize vocabulary.
- Map successful mutation responses to `status: 'ok'` with the canonical `item` and authoritative article `snapshot`. Map missing preview/static endpoints and successful non-JSON fallback pages to `unavailable`, `400`/`413`/`422` rejections to `validation-error`, and network/server failures to `transient-error`. Check an obsolete-update response before treating `404` as an unavailable endpoint.
- Let the controller retain rejected operations with `rejectionMessage` and skip them while unrelated changes synchronize. Offer removal and saving again for a rejected vocabulary item; preserve the controller's correction behavior if an update is used. Retry must not repeatedly submit an unchanged validation rejection.
- Present `confirmed`, `pending`, `local-only`, `storage-error`, and `sync-error` using `pendingCount`, `message`, `canRetry`, and `lastError`. Browser storage failure must not appear as durable success. Pending synchronization must still allow local removal.
- Reuse bounded retries, authoritative snapshot refresh, stale-response protection, and cross-tab storage events. Change the shared controller's annotation-specific lock-error message to feature-neutral wording before reusing it for vocabulary.

#### Canonical-ID reconciliation extension

`PersistenceControllerOptions` currently has no acknowledgment or ID-remapping hook. Returning a different `item.id` from `sendOperation()` updates confirmed state but leaves later queued operations targeting the old ID.

Add an optional acknowledgment reconciliation hook to the shared controller as part of STM-060. Keep occurrence matching in the vocabulary adapter; let the controller own durable queue changes and locking:

- When a create deduplicates to another ID, rewrite later matching operations' `itemId` and `item.id` to the canonical ID. Preserve operation IDs, ordering, and newer edits, including operations queued while the request was in flight.
- Reconcile the latest durable queue while holding the existing synchronization lock. Persist the canonical confirmed state and reconciled queue before treating the acknowledgment as complete. Recovery after an interrupted write or lost acknowledgment must safely replay the create and still remove the canonical occurrence when a delete follows.
- Update the active saved ID, marks, and drawer items from reconciled state. Browser reloads and waiting tabs must observe the canonical mapping; an in-memory alias alone is insufficient.
- Keep the hook optional so annotation behavior stays unchanged. Add shared-controller tests for the new hook and vocabulary tests for occurrence matching. Reuse STM-059's existing reliability suite rather than duplicating its queue implementation.

### 2. Dictionary lookup and vocabulary service

Create [`reader/src/scripts/dictionary.ts`](../../reader/src/scripts/dictionary.ts):

#### Types and client boundaries

- Define `DictionaryEntry` for provider-normalized lookup results, `VocabularyItem` for an article occurrence plus its saved meanings, and `VocabularyRecord` for the slug-keyed store. Keep lookup cache entries separate from persisted vocabulary and selected-sense UI state.
- Configure the existing `PersistenceController<VocabularyItem>` with vocabulary API and validation adapters, plus the optional canonical-ID reconciliation hook described above. Keep adapters independent of the DOM controller; do not implement another pending-operation queue alongside the lookup service.

#### Word normalization

Implement `normalizeLookupWord(rawSelectionText: string): string | null` with these rules:

- Trim whitespace and leading/trailing punctuation (`.,!?;:"'“”‘’()[]{}—–-`).
- Normalize internal curly apostrophes to ASCII apostrophes before stripping a trailing English possessive (`'s`) and validating. Preserve internal apostrophes in contractions such as `don't`.
- Validate single-word lexical token (`/^[a-zA-Z][a-zA-Z'-]{0,48}$/`) and normalize to lowercase.
- Keep the exact unnormalized `surfaceText`, quote prefix/suffix, and selection offsets separate from the normalized lookup key; punctuation/possessive normalization must not change the article anchor.

#### Article context capture

Capture the article quote before opening or focusing the popover:

- Build a separate block-aware context map that preserves paragraph, list-item, and `<br>` boundaries. Map the selected DOM range into that text.
- Preserve the existing flat quote map and its stored annotation coordinates. Do not insert separators into those coordinates.
- Implement `extractContextSentence(blockText, matchStart, matchEnd)` to return the containing sentence and the selected occurrence's offsets.
- Use English `Intl.Segmenter` sentence segmentation when available. Otherwise, retain the complete containing block so abbreviations and decimals remain intact. Include all intersecting sentence segments when a selection spans them.

Store the full sentence in `contextSentence`. Measure `contextMatchStart` and `contextMatchEnd` as UTF-16 offsets into it. The drawer may show an approximately 200-character excerpt with ellipses; storage and export retain the full text. Export bolds only the selected occurrence using its offsets.

#### Primary provider: Free Dictionary API

- Endpoint: `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`.
- Extract the headword, first available International Phonetic Alphabet (IPA) transcription, and first available HTTPS audio URL. Merge all `meanings`, including parts of speech, definitions, examples, and deduplicated synonyms.

#### Fallback provider: Wiktionary

- Endpoint: `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}`.
- Accepts only a non-empty `data.en` section; missing English meanings are an English-entry miss, even when other language sections exist. Extracts plain text from HTML via `DOMParser` and `textContent`, and maps `partOfSpeech`, `definitions[].definition`, and `definitions[].examples` into the unified `DictionaryEntry` schema. Render all provider strings as text rather than inserting provider HTML.
- Verify the fallback response shape and browser cross-origin resource sharing (CORS) behavior during implementation. Retain the external lookup link if the provider is unavailable.

#### Request ownership and failures

- Give each popover session and lookup a monotonically increasing identity. A response may render or enable Save only if both identities still match the active view; apply the same rule to primary, fallback, and cache-hit paths. Guard delayed popover removal callbacks with the original `dictionarySessionId` so a slow remove completion cannot dismiss a newer lookup.
- Abort outstanding fetches on replacement, Back navigation, dismissal, gesture transition to highlighting, or controller teardown. Check ownership after every await; cancellation must not start a fallback request or display an error for a closed session.
- Bound each provider attempt to five seconds using an abort controller/timer that remains active through `response.json()` body consumption (not only until response headers arrive), and continue to fallback for a timeout, transport failure, or invalid/empty primary entry. Cap normalized provider payloads to `VOCABULARY_LIMITS`. Distinguish an entry miss from provider/network failure and offer Retry. Disable Save during loading/error states.

#### Lookup cache

Use a least recently used (LRU) cache under `substack_dictionary_cache_v1`:

- Cache up to 200 resolved `DictionaryEntry` records in `localStorage` and an in-memory `Map` to avoid repeat network requests.
- Validate cached records on read, refresh recency on use, and tolerate malformed JSON, quota errors, or unavailable storage by continuing with the in-memory cache. Never cache a cancelled request as a miss.

#### Audio playback

Implement `playWordPronunciation(word: string, audioUrl?: string)`:

Play `new Audio(audioUrl)` when an audio URL is available. If the file is absent or playback fails, use the Web Speech API: `window.speechSynthesis.speak(new SpeechSynthesisUtterance(word))`.

#### Markdown export

Implement `formatVocabularyAsMarkdown(title: string, vocabularyItems: VocabularyItem[]): string`. Include saved definitions and the complete context sentence:

```markdown
# Vocabulary: <Article Title>

## epistemic (`/ˌɛpɪˈstɛmɪk/`)

- _adjective_: Of or relating to knowledge or the degree of validation of knowledge.

> **Context:** "This creates an **epistemic** bottleneck across the organization."
```

### 3. Dictionary popover

Create [`reader/src/components/DictionaryPopover.astro`](../../reader/src/components/DictionaryPopover.astro) and mount it in [`reader/src/layouts/PostLayout.astro`](../../reader/src/layouts/PostLayout.astro) alongside `<AnnotationToolbar />`:

#### Header controls

- Optional back arrow button (`#dictionary-back-btn`, shown after clicking a synonym chip to return to the previous word).
- Headword title (`#dictionary-word`), phonetic IPA badge (`#dictionary-phonetic`), audio pronunciation button (`#dictionary-audio-btn`, `aria-label="Listen to pronunciation"`).
- Action controls in `.dictionary-action-row`:
  - Shows `+ Save Word` (`#dictionary-save-word-btn`, or `+ Save Selected (N)` when specific definitions are clicked/checked).
  - When opened from an already-circled word in the article (`activeVocabId`), hides `#dictionary-save-word-btn` and shows a non-interactive `✓ Saved` badge (`#dictionary-saved-badge`) alongside a separate `Remove` button (`#dictionary-remove-word-btn`; clicking removes the word from `content/vocabulary.json` and unwraps the hand-drawn circle).
  - Save/Remove is available only for the original article lookup, with a valid captured quote and a ready entry (or stored saved entry). Disable Save during lookup and the initial local commit, and disable Remove while saving/removing, to prevent duplicate actions; pending server synchronization must not prevent removing a locally saved word.

#### Definitions and lookup states

Render these states in the scrollable `#dictionary-body`:

- **Loading State**: Compact skeleton shimmer / spinner (`Looking up "<word>"…`).
- **Rich Content State**:
  - Grouped by `partOfSpeech` badge (`noun`, `verb`, `adjective`, etc.).
  - Interactive definition items (`.dictionary-definition-item`): use labeled native checkboxes to select senses with pointer, touch, or keyboard, with visible focus and checked state. If none are selected, Save includes all definitions. Keep synonym buttons outside the checkbox labels so browsing does not toggle a sense.
  - Italicized example sentences (`"..."`) beneath definitions when available.
  - Synonym chips row (`.dictionary-synonyms`) with clickable `<button type="button" class="dictionary-synonym-chip" data-synonym="...">` pills that trigger an in-place lookup for that synonym.
- **Empty / Error State**: Friendly message (`No dictionary entry found for "<word>"`) with an external link to Wiktionary.

#### Footer guidance and attribution

- Subtle hint (`Click a definition to save only that meaning`) and attribution link (`Source: Free Dictionary / Wiktionary ↗`).

#### Article anchor and synonym navigation

- Keep an immutable article anchor (`slug`, `surfaceText`, `prefix`, `suffix`, context and offsets) separate from the displayed entry, request identity, navigation history, selected sense IDs, and `activeVocabId`.
- In synonym views, hide Save/Remove and show `Return to the article word to save`. Retain the original anchor without attaching it to a synonym.
- Clear selected senses and the current `activeVocabId` on each navigation. Back restores the saved ID only at the original article view; sense selection starts afresh.
- Reopening a saved item renders its stored definitions immediately. An optional full-entry lookup must not silently replace the saved sense subset or mutate persisted data.

#### Focus, dismissal, and positioning

- Use a positioned `role="dialog"` floating card (matching `AnnotationToolbar.astro`) with an accessible heading and a visible close button labeled `Close dictionary`. The shared gesture controller owns opening, outside-click dismissal (including plain prose and link clicks in `#prose-content`), and `Escape` handling.
- Resolve an outside interaction through the shared gesture router so dismissing an old card cannot clear a newly captured quote or cancel the replacement lookup. Closing through any path must cancel the old request and clean up its positioning callbacks.
- After capturing the quote, move focus into the popover to `#dictionary-word` (`tabindex="-1"`, falling back to `#dictionary-popover`). Move focus to `#dictionary-word` on synonym, Back, and lookup Retry transitions before replacing `#dictionary-body` or hiding `#dictionary-back-btn`. Announce loading, errors, and persistence status without repeatedly stealing focus as results arrive. On dismissal, return focus to the invoker or a stable article focus target if the original mark was rerendered/removed.
- Preserve the captured quote when focus collapses the live selection. A `selectionchange` caused by clicking/checking controls inside the popover must not dismiss the card or change the anchor.
- Position using document-relative anchor rects (and live mark re-measurement when anchored), clamp width/height to the viewport, and reposition after asynchronous content, resize, zoom, and scroll without scroll drift. Provide internal body scrolling when the entry exceeds available space.

### 4. Ink circles and article rendering

Coordinate marks in `reader/src/scripts/annotations.ts`, with circle styles in `reader/src/styles/components/dictionary.css`.

#### Vocabulary marks

Implement `wrapVocabularyRange` and `renderVocabularyMarks` with these constraints:

- Reuse the existing W3C `TextQuoteSelector` (`prefix`, `surfaceText`, `suffix`) and `buildTextMap` / `findTextMatch` infrastructure in [`reader/src/scripts/annotations.ts`](../../reader/src/scripts/annotations.ts). Wrap each saved occurrence in `<mark class="vocabulary-word" data-vocab-id="...">` inside `#prose-content`.
- Append an inline `<svg class="vocabulary-circle-svg" viewBox="0 0 120 44" preserveAspectRatio="none" aria-hidden="true">` inside the mark. Use a slightly asymmetric, single-pass Bezier path to resemble a hand-drawn ink oval, distinct from colored highlights.
- Style the path with `stroke: var(--color-accent); fill: none; stroke-linecap: round`.
- Keep decorative SVGs outside text mapping and selection hit testing (`pointer-events: none`); SVG content must not alter quote offsets or copied article text.

#### Shared rendering sequence

- Replace the direct `renderAnnotations()` call in `AnnotationManager._handlePersistenceStateChange()` with the prose render coordinator, and route vocabulary item changes through the same coordinator. Preserve the current distinction between item changes and status-only updates so retries do not unnecessarily rebuild marks or disturb focus.
- Route annotation and vocabulary mutations through one prose render coordinator. Before rerendering, remove vocabulary SVGs, unwrap both types of mark while preserving article text/inline elements, and normalize the container.
- Resolve anchors against clean prose, apply annotation ranges, then vocabulary ranges. Rebuild the live text-node map after every wrapping mutation; a `splitText()` operation invalidates previously captured node offsets. Both renderers must support intersecting ranges instead of sharing stale node maps.
- Prefer one circle per occurrence. If inline formatting splits a word into several text nodes, wrap the fragments with the same vocabulary ID without discarding formatting; jump/pulse and removal operate on all fragments, and the circle treatment must remain legible across them.
- Vocabulary removal discards its decorative SVG and unwraps only its own fragments, preserving nested annotation marks and inline formatting. Annotation removal likewise preserves vocabulary marks. Subsequent full rendering must be idempotent.
- If an occurrence cannot be re-anchored after article edits, retain the vocabulary record and definitions, show `Passage unavailable` in its card, and disable jumping rather than attaching it to an arbitrary repeated word. Add a vocabulary-specific match confidence check without changing existing annotation matching behavior implicitly.

#### Saved-word activation

- A resolved single click or keyboard activation of a circled word opens its stored entry with `✓ Saved` badge and `Remove` button; the shared router prevents the enclosing highlight click handler from also opening. Provide focusable activation with Enter/Space and an accessible name. Preserve native link activation where a word occurs inside a link; use the vocabulary drawer to review such an occurrence.

### 5. Shared gesture router

Coordinate mouse release, single-click, double-click, touch-end, and selection-change events in `reader/src/scripts/annotations.ts`:

- Coordinate existing highlight editing and dictionary opening in one event path. `activeAnnotationId` must not short-circuit a new double-click or drag. A resolved dictionary action clears annotation edit state and prevents the later single-click and double-click handlers from reopening its toolbar.
- Check selection ownership and lexical validity before routing. Use click count together with pointer movement and selection shape, not `detail` alone as a drag detector. A right-button interaction must not open either overlay.
- Route a double-click word to the dictionary even inside a highlight. A subsequent third click cancels that dictionary request/session and opens the toolbar for the resulting paragraph selection; stale responses cannot reopen it. Route drag selections, including a drag begun on a circled/highlighted word, to highlighting and suppress the following mark click.
- With no new selection, a single vocabulary-mark activation takes precedence over an enclosing annotation mark; an annotation-only activation retains its current editing behavior. Mark activation never runs after the same gesture has already produced a selection action.
- Keep `AnnotationToolbar.astro` focused strictly on highlighting and note-taking (drag selections and multi-word/paragraph selections).
- Keep a captured quote for pending actions independently of `window.getSelection()`. Process collapse/dismissal only when interaction is outside the active overlay; focus inside it is intentional. Dismiss the topmost overlay on Escape without also closing a separate drawer behind it.
- Tear down event listeners, observers, positioning callbacks, and requests when the article/controller is replaced, avoiding duplicate bindings on remount.

### 6. Vocabulary drawer and navigation

Add separate header and dock controls, and a Vocabulary tab in the existing annotations drawer.

#### Article header

- Add a separate **`📖 0 words`** button (`#post-vocab-toggle` with `#post-vocab-count`) next to `#post-notes-toggle` (`✏️ 0 notes`). Clicking `#post-vocab-toggle` opens the right drawer directly to the `Vocabulary` tab; clicking `#post-notes-toggle` opens the drawer directly to the `Notes & Highlights` tab.

#### Floating navigation dock

- Add a separate auto-hiding **`📖 Vocabulary`** button (`#floating-vocab-toggle` with `#floating-vocab-badge` and `#floating-vocab-tooltip`) that stays hidden when `vocabCount === 0`, smoothly glides in when at least one word is saved, and opens the right drawer directly to the `Vocabulary` tab.

#### Drawer tabs and actions

- Add a segmented tab bar in `.annotations-drawer-header`:
  - **Tab 1 (`data-drawer-tab="notes"`)**: `✏️ Notes & Highlights (<notesCount>)`
  - **Tab 2 (`data-drawer-tab="vocabulary"`)**: `📖 Vocabulary (<vocabCount>)`
- Render one selected tab and one visible panel in the initial HTML. Give the tablist a label, expose selected state and named tab panels, and implement Left/Right arrow navigation with activation/focus behavior consistent across supported browsers. Hidden panels must leave keyboard navigation and the accessibility tree; display the active state with a shape as well as color.
- Add `openDrawer(tab)` so header/dock triggers select their requested tab even when the drawer is already open. Switch tabs without closing the drawer (cancelling any pending export feedback timer on tab change or teardown), preserve existing vocabulary cards during status-only updates and restore focused controls across content re-renders, and keep each panel's empty state independent.
- Keep `.annotations-drawer-header` focused on the segmented tabs and close button (with `flex-wrap: wrap` safety spacing on very narrow viewports), and place `#drawer-export-btn` in a dedicated `.annotations-drawer-footer` bar at the bottom of the drawer so switching tabs never shifts header layout.
- On opening, move focus into the drawer; on closing, return it to the trigger (skipping trigger focus restoration when jumping to an article passage on mobile). Define the drawer as non-modal on desktop and modal (`aria-modal="true"`) when its mobile backdrop blocks the article, with focus containment and background inertness in the modal case.

#### Independent persistence status

STM-059 already renders `#annotations-sync-status`, `#annotations-sync-message`, and `#annotations-sync-retry`, wired to `AnnotationManager.retryPersistence()`:

- Keep these controls with the Notes & Highlights panel. Add separate vocabulary status, message, and Retry controls driven by its controller; vocabulary Retry must call only that controller's `retry()`.
- Keep both feature statuses in memory when switching tabs. Background annotation callbacks must not overwrite vocabulary status, and vocabulary callbacks must not clear annotation failures.
- Respect `canRetry` and preserve usable focus when status changes hide or disable Retry. Hidden panels and their status controls must leave keyboard navigation and the accessibility tree.

#### Tab-specific export

Place `#drawer-export-btn` in `.annotations-drawer-footer` and update its label from the active tab:

- **Notes & Highlights**: Show `📋 Export Notes` and copy `formatAnnotationsAsMarkdown()` for passage highlights and notes.
- **Vocabulary**: Show `📋 Export Vocabulary` and copy `formatVocabularyAsMarkdown()` for saved words, phonetics, definitions, and context sentences.

#### Vocabulary cards

Render saved items in `#vocabulary-list`:

- Each card displays the headword, phonetic IPA, a mini `🔊` audio button, part-of-speech + first saved definition (with any additional saved definitions and optional examples expandable inside a keyboard-accessible `<details class="vocabulary-card-more">` / `<summary>+N more</summary>` disclosure), the italicized context sentence from the article, and a `🗑️` delete button.
- Compare every displayed definition and example in `_handleVocabularyStateChange()` so edits to secondary definitions or examples trigger drawer re-rendering without changing definition count.
- Clicking a vocabulary card smooth-scrolls `#prose-content` to `<mark class="vocabulary-word" data-vocab-id="...">` and triggers a pulse animation.
- Provide a separate keyboard-operable jump action rather than nesting audio/delete buttons inside a button-like card. Audio/delete must not trigger jumping. Skip disabled jump buttons on unanchored cards when restoring focus after deletion (falling back to enabled card actions `vocab-audio` / `vocab-delete`, `#drawer-tab-vocabulary`, or `#annotations-drawer-close`); respect reduced-motion preferences for scrolling, pulses, and dock animations.

## Files to modify

| File                                                                                                         | Change                                                                                                                                                         |
| :----------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`reader/src/server/json-collection-middleware.ts`](../../reader/src/server/json-collection-middleware.ts) | New shared Connect/Vite middleware factory and validation helpers shared by `/api/annotations` and `/api/vocabulary` |
| [`reader/src/server/plugins/annotations.ts`](../../reader/src/server/plugins/annotations.ts) | Refactored to delegate shared HTTP, body-size, slug/ID validation, and store mutation boilerplate to `json-collection-middleware.ts` |
| [`reader/src/server/plugins/vocabulary.ts`](../../reader/src/server/plugins/vocabulary.ts) | New Vite dev server middleware persisting `content/vocabulary.json` via `/api/vocabulary` using `json-collection-middleware.ts` |
| [`reader/src/server/json-file-store.ts`](../../reader/src/server/json-file-store.ts) | Reuse the verified file store from `stm-059`, renaming its injectable `fs` option to `fileSystem` |
| [`reader/src/scripts/persistence.ts`](../../reader/src/scripts/persistence.ts) | Reuse the controller with separate vocabulary snapshot/pending keys; add optional acknowledgment reconciliation and feature-neutral lock-error text |
| [`reader/src/utils/vocabulary-limits.ts`](../../reader/src/utils/vocabulary-limits.ts) | New browser/server vocabulary limits for entries, context, and request payloads |
| [`reader/astro.config.mjs`](../../reader/astro.config.mjs) | Register `vocabularyApiPlugin()` |
| [`reader/src/scripts/dictionary.ts`](../../reader/src/scripts/dictionary.ts) | Shared types, lookup and vocabulary persistence clients, word normalization, dual-provider fetching with body-read timeout, payload capping, LRU cache, audio, context extraction, and Markdown export |
| [`reader/src/components/DictionaryPopover.astro`](../../reader/src/components/DictionaryPopover.astro) | New floating dictionary popover with audio, synonym chips, per-definition selection, `+ Save Word`, `✓ Saved` badge, and `Remove` |
| [`reader/src/styles/components/annotations.css`](../../reader/src/styles/components/annotations.css) | Style `.annotations-drawer-footer` and `.annotations-drawer-export-btn`, and keep `.annotations-drawer-header` compact for tabs + close button |
| [`reader/src/styles/components/dictionary.css`](../../reader/src/styles/components/dictionary.css) | Styles for dictionary popover, hand-drawn SVG ink oval (`mark.vocabulary-word`), segmented drawer tabs, mobile header/footer spacing, and vocabulary cards with expandable `<details>` definitions |
| [`reader/src/components/AnnotationsPanel.astro`](../../reader/src/components/AnnotationsPanel.astro) | Add drawer tabs, accessible `aria-controls`, dedicated export footer bar, vocabulary cards, independent persistence status/Retry controls, and tab-specific export |
| [`reader/src/components/FloatingNavigation.astro`](../../reader/src/components/FloatingNavigation.astro) | Add auto-hiding `#floating-vocab-toggle` button with count badge |
| [`reader/src/layouts/PostLayout.astro`](../../reader/src/layouts/PostLayout.astro) | Add `#post-vocab-toggle` (`📖 0 words`) badge in header meta, mount `<DictionaryPopover />`, and import `dictionary.css` |
| [`reader/src/scripts/annotations.ts`](../../reader/src/scripts/annotations.ts) | Route persistence item callbacks through coordinated rendering; add shared gestures, session-guarded popover lifecycle, focus management, `<details>` vocabulary rendering, and drawer tab switching |
| [`reader/src/scripts/__tests__/dictionary.test.ts`](../../reader/src/scripts/__tests__/dictionary.test.ts) | Unit tests for word normalization, primary/fallback API parsing, body-read timeout/cancellation, payload capping, caching, context sentence extraction, and Markdown Vocabulary Sheet export |
| [`reader/src/scripts/__tests__/annotations.test.ts`](../../reader/src/scripts/__tests__/annotations.test.ts) | Unit tests for gesture disambiguation, circled vocabulary wrapping, per-definition saving, focus preservation/restoration, `<details>` extra definitions, and drawer tab separation |
| [`reader/src/server/__tests__/annotations.test.ts`](../../reader/src/server/__tests__/annotations.test.ts) | Update injected `fs` option to `fileSystem` |
| [`reader/src/server/__tests__/json-file-store.test.ts`](../../reader/src/server/__tests__/json-file-store.test.ts) | Update injected `fs` option to `fileSystem` |
| [`reader/src/server/__tests__/vocabulary.test.ts`](../../reader/src/server/__tests__/vocabulary.test.ts) | Vocabulary API adapter integration with the shared store, occurrence deduplication, validation, and canonical IDs |
| [`reader/src/scripts/__tests__/vocabulary.test.ts`](../../reader/src/scripts/__tests__/vocabulary.test.ts) | Vocabulary adapter integration, canonical-ID retries/deletes, validation rejection recovery, Web Locks fallback, status routing, and namespace isolation |
| [`reader/src/scripts/__tests__/persistence.test.ts`](../../reader/src/scripts/__tests__/persistence.test.ts) | Extend existing coverage for optional acknowledgment reconciliation, interrupted persistence, and unchanged annotation behavior |
| [`.agents/README.md`](../README.md) | Registered `stm-060` in the ticket registry |

## Verification plan

### Automated checks

Run these checks from `reader/` after implementation:

```bash
cd reader
pnpm test
pnpm lint
pnpm lint:css
pnpm check
pnpm build
```

Required regression coverage:

- **Dictionary service**: primary/fallback parsing, missing English with other languages present, malformed entries, contractions with curly apostrophes, possessives, cache eviction/storage errors, provider timeout, cancellation without fallback, and out-of-order responses. Verify that an old response cannot render, change the active word, or enable Save after a newer lookup or dismissal.
- **Context and export**: adjacent paragraphs without literal newline nodes, list items/line breaks, inline markup, abbreviations, decimals, repeated words, and sentences longer than 200 characters. Stored/exported context remains complete, and only the selected occurrence is emphasized.
- **Session state**: synonym lookup never saves/removes an article occurrence; Back resets selected senses and restores the original saved ID only at the root view. Reopening a saved sense subset does not replace it with full-entry definitions.
- **Rendering and routing**: highlight then vocabulary, vocabulary then highlight, partial overlap, fragmented inline words, repeated rendering, removing either mark, and reloading. Text content and surviving marks remain intact; SVGs never enter the quote map. Assert routing priority for double/triple clicks, drags, and existing marks.
- **Vocabulary middleware integration**: verify occurrence deduplication/canonical IDs, vocabulary validation, repeated saves/deletes, and concurrent mutations through the shared file store. Use an isolated temporary content path; never mutate the user's files. Generic atomic-write failure and queue-recovery coverage stays in `stm-059`'s shared-helper suite.
- **Vocabulary persistence integration**: use the actual controller options and both vocabulary storage keys. Verify offline save/delete, rejected-item removal and re-saving, client/server size limits, missing Web Locks, preview/static non-JSON responses, and independent status/Retry behavior across drawer tabs. Preserve annotation state and cache namespaces.
- **Canonical-ID extension**: test a deduplicated create followed by update/delete, including a delete queued during the request, a lost acknowledgment, reload, interrupted local persistence, and a waiting second tab. The final snapshot and durable queue must reference the canonical ID, and deletion must not resurrect the occurrence. Test the optional hook in the existing shared-controller suite and prove annotation behavior remains unchanged.

Run the existing `persistence.test.ts`, `annotations.test.ts`, and server `json-file-store.test.ts` suites alongside the new vocabulary tests. Keep STM-059's generic reconciliation, rejection, lock-release, stale-response, and multi-client tests; add coverage for new hook behavior rather than duplicating the persistence engine.

Vitest currently runs in Node with custom DOM mocks. Keep unit/middleware tests there, but do not treat synthetic click counts or mocked ranges as proof of native selection, focus, or layout behavior. Required automated verification is limited to the commands above; no new browser-test framework is required. Manually verify the applicable gesture, focus, dismissal, and layout cases below in the user's local browser.

### Existing verification limits

STM-059's [recorded verification results](../issues/stm-059-reliable-annotation-persistence.md#results-after-review-fixes) report passing tests and production build, existing unrelated ESLint/Stylelint failures, and an Astro checker crash in `@emnapi/runtime`. Its manual browser checks remain unverified.

Re-run all acceptance commands during STM-060 implementation and report current results. If existing blockers persist, distinguish them from new failures and run focused lint/type checks on changed files. The prior results do not verify dictionary integration or its browser gestures.

### Manual checks

Start the dev server, then verify these workflows:

1. Start the reader dev server:
   ```bash
   cd reader
   pnpm dev
   ```
2. **Dictionary lookup**:
   - Open any article and **double-click** a single word in `#prose-content`.
   - Verify the Dictionary popover appears above/below the word and the Highlight toolbar does **not** appear.
   - Verify headword, phonetic IPA, `🔊` audio button, parts of speech, numbered definitions, example sentences, and clickable synonym chips render cleanly.
   - Click a synonym chip and verify in-place lookup + back button navigation.
3. **Saving and ink circles**:
   - Optionally click a specific definition row to select it (or leave unselected to save all meanings), then click `+ Save Word`.
   - Verify the word is wrapped in a hand-drawn SVG ink oval in the article prose, `content/vocabulary.json` is updated, the header `📖 1 word` badge updates, and the floating dock `📖 Vocabulary` button glides into view.
   - Click the circled word in the article: verify the Dictionary popover reopens above the word with the `✓ Saved` badge and `Remove` button.
4. **Drawer tabs and export**:
   - Click `📖 1 word` in the header or the floating dock `📖 Vocabulary` button: verify the right drawer opens directly to the `Vocabulary` tab.
   - Verify saved words do **not** appear in `Notes & Highlights` and passage highlights do **not** appear in `Vocabulary`.
   - Click `📋 Export Vocabulary` and verify the clipboard contains the standalone Markdown Vocabulary Sheet (with phonetics, definitions, and context sentence).
5. **Drag selection**:
   - Click and drag across a single word or multiple words: verify `#annotation-toolbar` appears as before and the Dictionary popover stays hidden.
6. **Existing marks and gesture sequences**:
   - Double-click a word inside an existing highlight, including when its annotation toolbar is already open. The dictionary must own the completed gesture without a later click reopening the toolbar.
   - Triple-click a paragraph, then drag from a circled word across a passage. Verify highlighting owns each completed selection and obsolete dictionary requests are cancelled.
   - Add a circle inside a highlight and a highlight across a circle, remove either one, and reload. Verify the other mark, inline formatting, and article text survive without duplicated SVGs. Repeat with a word split by inline emphasis.
   - Verify an ordinary link containing a saved word still navigates normally and vocabulary remains reviewable through the drawer.
7. **Synonyms, request races, and captured selection**:
   - Open a synonym from an unsaved and a saved article word; Save/Remove must be unavailable. Back restores only the original occurrence's actions and clears sense selection.
   - Throttle requests and open word A, then word B. Resolve A last; only B may render or be saved. Close during loading or triple-click into highlighting and verify no delayed response reopens the dictionary.
   - Move focus into definition checkboxes, audio, Back, and Save after the browser collapses the text selection. The popover must remain usable and saving must retain the original quote/context.
8. **Persistence and failure recovery**:
   - Save/remove words rapidly from two tabs, including different articles, and verify no unrelated item is lost. After an acknowledged deletion, reload a tab with stale confirmed cache; the word must not reappear.
   - Simulate unavailable API and failed writes: pending/local-only status must be visible; save then remove offline, reload, restore the API, and Retry. Verify the final file state matches the latest action without duplicate words or resurrected deletes.
   - Check preview/static mode: local saving/export works with clear local-only status. Return to the dev server on the same origin/storage and verify pending changes synchronize.
   - Disable Web Locks support and verify vocabulary stays locally saved without sending mutations; the status explains the localhost/HTTPS requirement. Restore support and Retry.
   - Trigger a vocabulary validation rejection, save another valid word, then remove and save the rejected word again. Verify unrelated changes synchronize and the unchanged rejection is not retried repeatedly.
   - Deduplicate a save to an existing occurrence while a local delete is queued, then reload and repeat from two tabs. Verify the canonical item is deleted with no duplicate or stranded pending operation.
   - Leave annotation changes pending while vocabulary is confirmed, then reverse the states. Switch tabs and use each Retry control; each panel must keep its own status and target its own controller.
9. **Keyboard and layout**:
   - Double-click a word, choose senses with Space, save, reopen a saved mark with Enter/Space, and dismiss with Escape/Close. Verify focus returns to a sensible article target or invoker.
   - Navigate both drawer tabs with arrow keys, operate jump/audio/delete independently, and verify hidden panels are not tabbable. On mobile, verify modal drawer focus containment; on desktop, verify non-modal behavior.
   - Check viewport edges, asynchronous card growth, scrolling, resize, 200% zoom, long definitions/context, light/dark themes, and reduced motion. The popover must stay readable and its controls reachable.

Run the applicable manual checks in the user's local browser and record its name/version and the results. Additional Chrome, Edge, Firefox, Safari, or touch-device checks are optional and do not block completion; record untested browser/device behavior as unverified. Mock external dictionary responses where needed to make race/error cases reproducible; also perform a live provider/CORS smoke check in the local browser.

### Verification results

- `pnpm test`: passed all 339 tests in 24 files (`42` in `annotations.test.ts`, `14` in `dictionary.test.ts`, `19` in `persistence.test.ts`, `3` in `vocabulary.test.ts`, `5` in `src/server/__tests__/vocabulary.test.ts`, plus the existing reader/server suites).
- `pnpm build` (run in sandbox with `ASTRO_TELEMETRY_DISABLED=1 HOME=/tmp`): passed; generated 1,277 pages and indexed 1,273 pages (61,732 words) in Pagefind.
- Focused ESLint on all 20 modified/new STM-060 TypeScript, Astro, and config files (`astro.config.mjs`, `AnnotationsPanel.astro`, `DictionaryPopover.astro`, `FloatingNavigation.astro`, `PostLayout.astro`, `annotations.ts`, `dictionary.ts`, `persistence.ts`, `json-collection-middleware.ts`, `json-file-store.ts`, `plugins/annotations.ts`, `plugins/vocabulary.ts`, `vocabulary-limits.ts`, and their 7 test suites): passed with 0 errors (85 pre-existing `@typescript-eslint/no-explicit-any` warnings in `annotations.test.ts`). Repo-wide `pnpm lint` remains blocked by pre-existing errors in unrelated files.
- Focused Stylelint on all modified/new STM-060 CSS and Astro files (`annotations.css`, `dictionary.css`, `DictionaryPopover.astro`, `AnnotationsPanel.astro`, `FloatingNavigation.astro`, `PostLayout.astro`): passed with 0 errors. Repo-wide `pnpm lint:css` remains blocked by pre-existing errors in unrelated stylesheets/components.
- `pnpm exec tsc --noEmit --project tsconfig.json`: 0 errors in all STM-060 files; only 11 pre-existing errors remain in unrelated test files (`src/scripts/__tests__/font-toggle.test.ts`, `src/scripts/__tests__/persistence.test.ts`, `src/server/__tests__/annotations.test.ts`, and `src/server/__tests__/json-file-store.test.ts`).
- `pnpm check`: blocked by the pre-existing Astro checker crash in `@emnapi/runtime` (`this.bridge.deleteEnv is not a function`).
- Manual browser verification checks above remain to be recorded after interactive testing in the local browser.
