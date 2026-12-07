import { ANNOTATION_COLORS, type AnnotationColor } from '../utils/colors';
import { ANNOTATION_LIMITS } from '../utils/annotation-limits';
import {
  buildWiktionaryUrl,
  captureRangeSentenceContext,
  createVocabularyPersistenceController,
  formatContextExcerpt,
  formatVocabularyAsMarkdown,
  generateVocabularyId,
  getTextMapOffset,
  isIgnoredProseElement,
  isSameVocabularyOccurrence,
  lookupDictionaryWord,
  normalizeLookupWord,
  playWordPronunciation,
  selectMeaningsForSave,
  type DictionaryEntry,
  type VocabularyAnchor,
  type VocabularyItem,
} from './dictionary';
import {
  createJsonPersistenceApiAdapter,
  PersistenceController,
  type PersistenceApiAdapter,
  type PersistenceStatus,
} from './persistence';

export type { AnnotationColor, PersistenceStatus, VocabularyItem };

export interface Annotation {
  id: string;
  text: string;
  prefix: string;
  suffix: string;
  color: AnnotationColor;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export type AnnotationsRecord = Record<string, Annotation[]>;

export interface TextNodeMapping {
  node: Text;
  start: number;
  end: number;
}

export interface TextMap {
  fullText: string;
  textNodes: TextNodeMapping[];
}

export const CONTEXT_LENGTH = 32;
export const STORAGE_KEY = 'substack_annotations_cache_v1';
export const PENDING_STORAGE_KEY = 'substack_annotations_pending_v1';

/** Checks user-entered sizes before adding a durable operation. */
function _validateAnnotationMutation(annotation: Annotation): string | null {
  if (annotation.text.length > ANNOTATION_LIMITS.text) {
    return `Select at most ${ANNOTATION_LIMITS.text.toLocaleString()} characters to highlight.`;
  }
  if (annotation.note && annotation.note.length > ANNOTATION_LIMITS.note) {
    return `Keep notes within ${ANNOTATION_LIMITS.note.toLocaleString()} characters.`;
  }
  return null;
}

/**
 * Validates and normalizes an annotation object from storage or API payloads.
 */
export function isValidAnnotation(rawValue: unknown): Annotation | null {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return null;
  }

  const candidate = rawValue as Record<string, unknown>;
  const { id, text, prefix, suffix, color, note, createdAt, updatedAt } = candidate;

  if (typeof id !== 'string' || !id.trim()) return null;
  if (typeof text !== 'string' || !text.trim()) return null;
  if (
    typeof color !== 'string' ||
    !Object.prototype.hasOwnProperty.call(ANNOTATION_COLORS, color)
  ) {
    return null;
  }
  if (prefix !== undefined && typeof prefix !== 'string') return null;
  if (suffix !== undefined && typeof suffix !== 'string') return null;
  if (note !== undefined && typeof note !== 'string') return null;
  if (createdAt !== undefined && typeof createdAt !== 'string') return null;
  if (updatedAt !== undefined && typeof updatedAt !== 'string') return null;

  const trimmedNote = typeof note === 'string' ? note.trim() : '';
  const normalizedAnnotation: Annotation = {
    id,
    text,
    prefix: prefix ?? '',
    suffix: suffix ?? '',
    color: color as AnnotationColor,
    createdAt: createdAt ?? '',
    updatedAt: updatedAt ?? '',
  };
  if (trimmedNote) {
    normalizedAnnotation.note = trimmedNote;
  }
  return normalizedAnnotation;
}

/**
 * Creates the server persistence API adapter for /api/annotations.
 */
export function createAnnotationApiAdapter(): PersistenceApiAdapter<Annotation> {
  return createJsonPersistenceApiAdapter<Annotation>({
    endpoint: '/api/annotations',
    itemField: 'annotation',
    listField: 'annotations',
    validateItem: isValidAnnotation,
    missingItemMessage: 'Missing annotation item payload',
  });
}

/**
 * Generates a collision-resistant unique identifier for an annotation.
 */
export function generateAnnotationId(): string {
  const timestamp = Date.now().toString(36);
  const randomSuffix = Math.random().toString(36).substring(2, 7);
  return `ann_${timestamp}_${randomSuffix}`;
}

/**
 * Returns all locally cached annotations from localStorage.
 */
export function getAllLocalAnnotations(): AnnotationsRecord {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const rawJson = window.localStorage.getItem(STORAGE_KEY);
    return rawJson ? JSON.parse(rawJson) : {};
  } catch {
    return {};
  }
}

/**
 * Returns locally cached annotations for a specific article slug.
 */
export function getLocalAnnotations(slug: string): Annotation[] {
  const allAnnotations = getAllLocalAnnotations();
  return Array.isArray(allAnnotations[slug]) ? allAnnotations[slug] : [];
}

/**
 * Writes annotations for a specific article slug to localStorage cache.
 */
export function saveLocalAnnotations(slug: string, annotations: Annotation[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const allAnnotations = getAllLocalAnnotations();
    if (!annotations || annotations.length === 0) {
      delete allAnnotations[slug];
    } else {
      allAnnotations[slug] = annotations;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(allAnnotations));
  } catch (error) {
    console.warn('[annotations] Failed to write localStorage cache:', error);
  }
}

/**
 * Fetches persisted annotations for a slug from the dev server API.
 */
export async function fetchServerAnnotations(slug: string): Promise<Annotation[] | null> {
  try {
    const response = await fetch(`/api/annotations?slug=${encodeURIComponent(slug)}`);
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return null;
  }
}

/**
 * Saves or updates a single annotation on the dev server API.
 */
export async function saveServerAnnotation(slug: string, annotation: Annotation): Promise<boolean> {
  try {
    const response = await fetch('/api/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, annotation }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Deletes an annotation from the dev server API.
 */
export async function deleteServerAnnotation(slug: string, id: string): Promise<boolean> {
  try {
    const response = await fetch(
      `/api/annotations?slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Merges local and server annotations by ID, resolving conflicts with latest updatedAt.
 */
export function mergeAnnotations(local: Annotation[], server: Annotation[]): Annotation[] {
  const annotationMap = new Map<string, Annotation>();
  for (const item of server) {
    if (item && item.id) {
      annotationMap.set(item.id, item);
    }
  }
  for (const item of local) {
    if (item && item.id) {
      const existingAnnotation = annotationMap.get(item.id);
      if (!existingAnnotation) {
        annotationMap.set(item.id, item);
      } else {
        const localTime = new Date(item.updatedAt || item.createdAt || 0).getTime();
        const serverTime = new Date(
          existingAnnotation.updatedAt || existingAnnotation.createdAt || 0
        ).getTime();
        if (localTime > serverTime) {
          annotationMap.set(item.id, item);
        }
      }
    }
  }
  return Array.from(annotationMap.values());
}

/**
 * Determines whether a text node should be excluded from annotation mapping.
 */
function _isTextNodeIgnored(node: Node): boolean {
  let parent = node.parentElement;
  while (parent) {
    if (isIgnoredProseElement(parent)) {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

/**
 * Builds a flat concatenated text string and node offset map for a container element.
 */
export function buildTextMap(container: HTMLElement): TextMap {
  const textNodes: TextNodeMapping[] = [];
  let fullText = '';

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (_isTextNodeIgnored(node)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let currentNode = walker.nextNode();
  while (currentNode) {
    const textNode = currentNode as Text;
    const text = textNode.nodeValue || '';
    const start = fullText.length;
    const end = start + text.length;
    textNodes.push({ node: textNode, start, end });
    fullText += text;
    currentNode = walker.nextNode();
  }

  return { fullText, textNodes };
}

/**
 * Extracts the exact text and 32-character prefix and suffix context for a DOM selection.
 */
export function extractSelectionQuote(
  selection: Selection,
  container: HTMLElement
): { text: string; prefix: string; suffix: string } | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) {
    return null;
  }

  const text = range.toString();
  if (!text || !text.trim()) {
    return null;
  }

  const { fullText, textNodes } = buildTextMap(container);
  const startIdx = getTextMapOffset(textNodes, range.startContainer, range.startOffset);
  const endIdx = getTextMapOffset(textNodes, range.endContainer, range.endOffset);

  if (startIdx !== -1 && endIdx !== -1 && startIdx < endIdx) {
    const prefix = fullText.slice(Math.max(0, startIdx - CONTEXT_LENGTH), startIdx);
    const suffix = fullText.slice(endIdx, Math.min(fullText.length, endIdx + CONTEXT_LENGTH));
    return { text, prefix, suffix };
  }

  const matchIndex = fullText.indexOf(text);
  if (matchIndex !== -1) {
    const prefix = fullText.slice(Math.max(0, matchIndex - CONTEXT_LENGTH), matchIndex);
    const suffix = fullText.slice(
      matchIndex + text.length,
      Math.min(fullText.length, matchIndex + text.length + CONTEXT_LENGTH)
    );
    return { text, prefix, suffix };
  }

  return { text, prefix: '', suffix: '' };
}

/**
 * Calculates context match score between candidate position and stored prefix/suffix.
 */
function _scoreCandidate(
  fullText: string,
  candidateStart: number,
  candidateEnd: number,
  prefix: string,
  suffix: string
): number {
  let score = 0;
  if (prefix) {
    const actualPrefix = fullText.slice(
      Math.max(0, candidateStart - prefix.length),
      candidateStart
    );
    let matchLen = 0;
    for (let i = 1; i <= Math.min(actualPrefix.length, prefix.length); i++) {
      if (actualPrefix[actualPrefix.length - i] === prefix[prefix.length - i]) {
        matchLen++;
      } else {
        break;
      }
    }
    score += matchLen * 2;
  }
  if (suffix) {
    const actualSuffix = fullText.slice(candidateEnd, candidateEnd + suffix.length);
    let matchLen = 0;
    for (let i = 0; i < Math.min(actualSuffix.length, suffix.length); i++) {
      if (actualSuffix[i] === suffix[i]) {
        matchLen++;
      } else {
        break;
      }
    }
    score += matchLen * 2;
  }
  return score;
}

/**
 * Finds the best character range match for an annotation using TextQuoteSelector matching.
 */
export function findTextMatch(
  fullText: string,
  text: string,
  prefix: string,
  suffix: string
): { start: number; end: number } | null {
  if (!text || !fullText) return null;

  if (prefix || suffix) {
    const exactQuery = prefix + text + suffix;
    const exactPos = fullText.indexOf(exactQuery);
    if (exactPos !== -1) {
      const start = exactPos + prefix.length;
      return { start, end: start + text.length };
    }
  }

  const candidates: number[] = [];
  let pos = fullText.indexOf(text, 0);
  while (pos !== -1) {
    candidates.push(pos);
    pos = fullText.indexOf(text, pos + 1);
  }

  if (candidates.length === 1) {
    return { start: candidates[0], end: candidates[0] + text.length };
  }

  if (candidates.length > 1) {
    let bestScore = -1;
    let bestPos = candidates[0];

    for (const candidateOffset of candidates) {
      const score = _scoreCandidate(
        fullText,
        candidateOffset,
        candidateOffset + text.length,
        prefix,
        suffix
      );
      if (score > bestScore) {
        bestScore = score;
        bestPos = candidateOffset;
      }
    }

    return { start: bestPos, end: bestPos + text.length };
  }

  return null;
}

function _wrapTextNodes(
  textNodes: TextNodeMapping[],
  start: number,
  end: number,
  createMark: (targetTextNode: Text) => HTMLElement
): HTMLElement[] {
  const createdMarks: HTMLElement[] = [];
  const intersectingNodes = textNodes.filter((item) => item.end > start && item.start < end);

  for (let index = intersectingNodes.length - 1; index >= 0; index--) {
    const { node, start: nodeStartInFull, end: nodeEndInFull } = intersectingNodes[index];
    const offsetStart = Math.max(start, nodeStartInFull) - nodeStartInFull;
    const offsetEnd = Math.min(end, nodeEndInFull) - nodeStartInFull;

    if (offsetStart >= offsetEnd) continue;

    if (offsetEnd < node.length) {
      node.splitText(offsetEnd);
    }

    let targetTextNode = node;
    if (offsetStart > 0) {
      targetTextNode = node.splitText(offsetStart);
    }

    const mark = createMark(targetTextNode);
    createdMarks.unshift(mark);
  }

  return createdMarks;
}

function _applyMatchedRanges<T extends { start: number; end: number }>(
  container: HTMLElement,
  matches: T[],
  wrapMatch: (textNodes: TextNodeMapping[], match: T) => void
): void {
  matches.sort((leftMatch, rightMatch) => rightMatch.start - leftMatch.start);
  for (const match of matches) {
    const { textNodes } = buildTextMap(container);
    wrapMatch(textNodes, match);
  }
}

/**
 * Splits and wraps text nodes intersecting [start, end] with mark.annotation-highlight elements.
 */
export function wrapTextRange(
  textNodes: TextNodeMapping[],
  start: number,
  end: number,
  annotation: Annotation
): HTMLElement[] {
  return _wrapTextNodes(textNodes, start, end, (targetTextNode) => {
    const mark = document.createElement('mark');
    mark.className = 'annotation-highlight';
    mark.setAttribute('data-annotation-id', annotation.id);
    mark.setAttribute('data-color', annotation.color);
    mark.setAttribute('data-has-note', annotation.note ? 'true' : 'false');
    if (annotation.note) {
      mark.setAttribute('title', annotation.note);
    }

    targetTextNode.replaceWith(mark);
    mark.appendChild(targetTextNode);
    return mark;
  });
}

/**
 * Unwraps and cleans all annotation marks within a container element.
 */
export function clearAnnotations(container: HTMLElement): void {
  const marks = container.querySelectorAll('mark.annotation-highlight');
  marks.forEach((mark) => {
    mark.replaceWith(...Array.from(mark.childNodes));
  });
  container.normalize();
}

/**
 * Re-anchors and wraps all annotations inside a container element.
 */
export function renderAnnotations(container: HTMLElement, annotations: Annotation[]): void {
  clearAnnotations(container);
  if (!annotations || annotations.length === 0) return;

  const { fullText } = buildTextMap(container);
  const matches: { annotation: Annotation; start: number; end: number }[] = [];

  for (const annotation of annotations) {
    const match = findTextMatch(fullText, annotation.text, annotation.prefix, annotation.suffix);
    if (match) {
      matches.push({ annotation, start: match.start, end: match.end });
    }
  }

  _applyMatchedRanges(container, matches, (textNodes, { annotation, start, end }) => {
    wrapTextRange(textNodes, start, end, annotation);
  });
}

/**
 * Finds a high-confidence character range for a saved vocabulary occurrence,
 * returning null instead of attaching to an unrelated repeated word if edited.
 */
export function findVocabularyMatch(
  fullText: string,
  surfaceText: string,
  prefix: string,
  suffix: string
): { start: number; end: number } | null {
  if (!surfaceText || !fullText) return null;

  const candidates: number[] = [];
  let searchOffset = fullText.indexOf(surfaceText, 0);
  while (searchOffset !== -1) {
    candidates.push(searchOffset);
    searchOffset = fullText.indexOf(surfaceText, searchOffset + 1);
  }
  if (candidates.length === 0) return null;

  const expectedContextLength = prefix.length + suffix.length;
  if (expectedContextLength === 0) {
    return candidates.length === 1
      ? { start: candidates[0], end: candidates[0] + surfaceText.length }
      : null;
  }

  let bestScore = -1;
  let secondBestScore = -1;
  let bestCandidate = -1;

  for (const candidateOffset of candidates) {
    const score = _scoreCandidate(
      fullText,
      candidateOffset,
      candidateOffset + surfaceText.length,
      prefix,
      suffix
    );
    if (score > bestScore) {
      secondBestScore = bestScore;
      bestScore = score;
      bestCandidate = candidateOffset;
    } else if (score > secondBestScore) {
      secondBestScore = score;
    }
  }

  // _scoreCandidate multiplies matched chars by 2; require >= 50% of expected context and no tie
  const matchedChars = bestScore / 2;
  const minRequiredChars = Math.min(8, Math.max(1, Math.ceil(expectedContextLength * 0.5)));
  if (matchedChars < minRequiredChars || bestScore === secondBestScore || bestCandidate === -1) {
    return null;
  }

  return { start: bestCandidate, end: bestCandidate + surfaceText.length };
}

function _createVocabularyCircleSvg(): SVGElement | HTMLElement {
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const svgElement =
    typeof document.createElementNS === 'function'
      ? document.createElementNS(svgNamespace, 'svg')
      : document.createElement('svg');
  svgElement.setAttribute('class', 'vocabulary-circle-svg');
  svgElement.setAttribute('viewBox', '0 0 120 44');
  svgElement.setAttribute('preserveAspectRatio', 'none');
  svgElement.setAttribute('aria-hidden', 'true');

  const pathElement =
    typeof document.createElementNS === 'function'
      ? document.createElementNS(svgNamespace, 'path')
      : document.createElement('path');
  pathElement.setAttribute(
    'd',
    'M 3 23 C 2 4, 16 2, 60 3 C 104 4, 118 6, 118 22 C 118 38, 104 42, 58 41 C 16 40, 2 38, 3 23 Z'
  );
  svgElement.appendChild(pathElement);
  return svgElement;
}

function _isElementInsideAnchorLink(element: HTMLElement): boolean {
  if (element.closest?.('a[href]')) {
    return true;
  }
  let cursor = element.parentElement;
  while (cursor) {
    if (cursor.tagName?.toUpperCase() === 'A' && cursor.hasAttribute?.('href')) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

/**
 * Splits and wraps text nodes intersecting [start, end) with mark.vocabulary-word elements
 * and decorative hand-drawn ink SVG ovals.
 */
export function wrapVocabularyRange(
  textNodes: TextNodeMapping[],
  start: number,
  end: number,
  vocabularyItem: Pick<VocabularyItem, 'id' | 'word' | 'surfaceText'>
): HTMLElement[] {
  const createdMarks = _wrapTextNodes(textNodes, start, end, (targetTextNode) => {
    const mark = document.createElement('mark');
    mark.className = 'vocabulary-word';
    mark.setAttribute('data-vocab-id', vocabularyItem.id);
    mark.setAttribute('data-word', vocabularyItem.word);

    targetTextNode.replaceWith(mark);
    mark.appendChild(targetTextNode);
    mark.appendChild(_createVocabularyCircleSvg() as Node);
    return mark;
  });

  if (createdMarks.length > 0 && !_isElementInsideAnchorLink(createdMarks[0])) {
    createdMarks[0].setAttribute('role', 'button');
    createdMarks[0].setAttribute('tabindex', '0');
    createdMarks[0].setAttribute(
      'aria-label',
      `Saved word: ${vocabularyItem.word}. View dictionary definition`
    );
  }

  return createdMarks;
}

/** Unwraps and cleans all vocabulary marks and decorative SVGs within a container element. */
export function clearVocabularyMarks(container: HTMLElement): void {
  container.querySelectorAll('.vocabulary-circle-svg').forEach((svgElement) => {
    svgElement.replaceWith();
  });
  const marks = container.querySelectorAll('mark.vocabulary-word');
  marks.forEach((mark) => {
    mark.replaceWith(...Array.from(mark.childNodes));
  });
  container.normalize();
}

/** Removes vocabulary marks and SVGs for a specific vocabulary ID from the container. */
export function removeVocabularyMark(container: HTMLElement, vocabId: string): void {
  const marks = container.querySelectorAll(`mark.vocabulary-word[data-vocab-id="${vocabId}"]`);
  marks.forEach((mark) => {
    mark.querySelectorAll('.vocabulary-circle-svg').forEach((svgElement) => {
      svgElement.replaceWith();
    });
    mark.replaceWith(...Array.from(mark.childNodes));
  });
  container.normalize();
}

/** Renders vocabulary ink marks against clean/current prose and returns anchored vocabulary IDs. */
export function renderVocabularyMarks(
  container: HTMLElement,
  vocabularyItems: readonly VocabularyItem[]
): Set<string> {
  clearVocabularyMarks(container);
  const anchoredIds = new Set<string>();
  if (!vocabularyItems || vocabularyItems.length === 0) return anchoredIds;

  const { fullText } = buildTextMap(container);
  const matches: { item: VocabularyItem; start: number; end: number }[] = [];

  for (const vocabItem of vocabularyItems) {
    const match = findVocabularyMatch(
      fullText,
      vocabItem.surfaceText,
      vocabItem.prefix,
      vocabItem.suffix
    );
    if (match) {
      matches.push({ item: vocabItem, start: match.start, end: match.end });
      anchoredIds.add(vocabItem.id);
    }
  }

  _applyMatchedRanges(container, matches, (textNodes, { item, start, end }) => {
    wrapVocabularyRange(textNodes, start, end, item);
  });

  return anchoredIds;
}

/**
 * Coordinates rendering for both annotation highlights and circled vocabulary words.
 * Strips SVGs and unwraps both mark types before resolving anchors against clean prose,
 * rebuilding text-node mappings before every wrap to preserve overlapping/split ranges.
 */
export function renderProseMarks(
  container: HTMLElement,
  annotations: readonly Annotation[],
  vocabularyItems: readonly VocabularyItem[]
): Set<string> {
  clearVocabularyMarks(container);
  clearAnnotations(container);

  const anchoredVocabIds = new Set<string>();
  const { fullText } = buildTextMap(container);

  const annotationMatches: { annotation: Annotation; start: number; end: number }[] = [];
  for (const annotation of annotations) {
    const match = findTextMatch(fullText, annotation.text, annotation.prefix, annotation.suffix);
    if (match) {
      annotationMatches.push({ annotation, start: match.start, end: match.end });
    }
  }

  const vocabularyMatches: { item: VocabularyItem; start: number; end: number }[] = [];
  for (const vocabItem of vocabularyItems) {
    const match = findVocabularyMatch(
      fullText,
      vocabItem.surfaceText,
      vocabItem.prefix,
      vocabItem.suffix
    );
    if (match) {
      vocabularyMatches.push({ item: vocabItem, start: match.start, end: match.end });
      anchoredVocabIds.add(vocabItem.id);
    }
  }

  _applyMatchedRanges(container, annotationMatches, (textNodes, { annotation, start, end }) => {
    wrapTextRange(textNodes, start, end, annotation);
  });

  _applyMatchedRanges(container, vocabularyMatches, (textNodes, { item, start, end }) => {
    wrapVocabularyRange(textNodes, start, end, item);
  });

  return anchoredVocabIds;
}

/**
 * Removes marks for a specific annotation ID from the container.
 */
export function removeAnnotationMark(container: HTMLElement, id: string): void {
  const marks = container.querySelectorAll(`mark.annotation-highlight[data-annotation-id="${id}"]`);
  marks.forEach((mark) => {
    mark.replaceWith(...Array.from(mark.childNodes));
  });
  container.normalize();
}

/**
 * Formats an ISO date string into a friendly localized display string.
 */
export function formatAnnotationDate(iso: string): string {
  try {
    const date = new Date(iso);
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

/**
 * Formats a collection of annotations into markdown blockquotes with notes.
 */
export function formatAnnotationsAsMarkdown(title: string, annotations: Annotation[]): string {
  const lines: string[] = [`# Notes & Highlights: ${title}`, ''];
  for (const annotation of annotations) {
    const quote = annotation.text
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    lines.push(quote);
    if (annotation.note) {
      lines.push('');
      lines.push(`**Note:** ${annotation.note}`);
    }
    lines.push('');
    lines.push(`*Highlighted on ${formatAnnotationDate(annotation.createdAt)}*`);
    lines.push('');
    lines.push('---');
    lines.push('');
  }
  return lines.join('\n').trim();
}

/**
 * Escapes HTML entities for safe template injection.
 */
function _escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export type DrawerTabId = 'notes' | 'vocabulary';

interface DictionaryHistoryFrame {
  word: string;
  entry: DictionaryEntry | null;
}

interface AnchorBoundingRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
}

function _setHidden(element: HTMLElement | null, hidden: boolean): void {
  if (!element) return;
  if ('hidden' in element) {
    (element as HTMLElement & { hidden: boolean }).hidden = hidden;
  }
  if (hidden) {
    element.setAttribute('hidden', '');
  } else {
    element.removeAttribute('hidden');
  }
}

function _prefersReducedMotion(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

let activeAnnotationManagerInstance: AnnotationManager | null = null;

/**
 * Controller class coordinating inline annotations, double-click dictionary lookups,
 * hand-drawn vocabulary circles, shared gesture routing, and tabbed drawer panels.
 */
export class AnnotationManager {
  private slug: string;
  private container: HTMLElement;
  private annotations: Annotation[] = [];
  private vocabularyItems: VocabularyItem[] = [];
  private anchoredVocabularyIds = new Set<string>();

  private persistence: PersistenceController<Annotation>;
  private vocabularyPersistence: PersistenceController<VocabularyItem>;
  private persistenceStatus: PersistenceStatus = {
    kind: 'confirmed',
    pendingCount: 0,
    message: '',
    canRetry: false,
  };
  private vocabularyStatus: PersistenceStatus = {
    kind: 'confirmed',
    pendingCount: 0,
    message: '',
    canRetry: false,
  };

  private eventsBound = false;
  private destroyed = false;
  private cleanupCallbacks: Array<() => void> = [];
  private exportFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

  private activeAnnotationId: string | null = null;
  private pendingSelection: { text: string; prefix: string; suffix: string } | null = null;
  private activeDrawerTab: DrawerTabId = 'notes';
  private drawerTriggerElement: HTMLElement | null = null;
  private inertSiblings: HTMLElement[] = [];
  private pendingVocabFocusIndex: number | null = null;
  private hasRenderedNotesList = false;
  private hasRenderedVocabList = false;

  // Shared pointer gesture tracking
  private pointerDownButton = 0;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private pointerMoved = false;
  private hasActivePointerDown = false;
  private ignoreCurrentPointerGesture = false;
  private suppressNextMarkClick = false;
  private suppressMarkClickTimer: ReturnType<typeof setTimeout> | null = null;
  private handledDoubleClickOnMouseUp = false;

  // Dictionary popover session & async request ownership
  private dictionarySessionId = 0;
  private dictionaryRequestId = 0;
  private dictionaryAbortController: AbortController | null = null;
  private dictionaryHistory: DictionaryHistoryFrame[] = [];
  private dictionaryAnchor: VocabularyAnchor | null = null;
  private dictionaryAnchorRect: AnchorBoundingRect | null = null;
  private dictionaryRootVocabId: string | null = null;
  private dictionaryActiveVocabId: string | null = null;
  private dictionaryCurrentWord: string | null = null;
  private dictionaryCurrentEntry: DictionaryEntry | null = null;
  private dictionarySelectedSenseKeys = new Set<string>();
  private dictionaryIsLoading = false;
  private dictionaryIsSaving = false;
  private dictionaryInvokerElement: HTMLElement | null = null;

  constructor(slug: string, container: HTMLElement) {
    this.slug = slug;
    this.container = container;
    this.persistence = new PersistenceController<Annotation>({
      scopeKey: slug,
      cacheStorageKey: STORAGE_KEY,
      pendingStorageKey: PENDING_STORAGE_KEY,
      getItemId: (annotation) => annotation.id,
      validateItem: isValidAnnotation,
      validateMutationItem: _validateAnnotationMutation,
      api: createAnnotationApiAdapter(),
      onStateChange: (nextAnnotations, nextStatus) => {
        this._handlePersistenceStateChange(nextAnnotations, nextStatus);
      },
    });

    this.vocabularyPersistence = createVocabularyPersistenceController(slug, {
      onStateChange: (nextItems, nextStatus) => {
        this._handleVocabularyStateChange(nextItems, nextStatus);
      },
    });
  }

  /** Initializes the manager, binds coordinated listeners, and hydrates durable/server state. */
  public async init(): Promise<void> {
    if (this.destroyed) return;
    if (!this.eventsBound) {
      this.bindEvents();
      this.eventsBound = true;
    }
    await Promise.all([this.persistence.init(), this.vocabularyPersistence.init()]);
  }

  public getAnnotations(): Annotation[] {
    return [...this.annotations];
  }

  public getVocabularyItems(): VocabularyItem[] {
    return [...this.vocabularyItems];
  }

  public getPersistenceStatus(): PersistenceStatus {
    return { ...this.persistenceStatus };
  }

  public getVocabularyStatus(): PersistenceStatus {
    return { ...this.vocabularyStatus };
  }

  public getActiveDrawerTab(): DrawerTabId {
    return this.activeDrawerTab;
  }

  /** Retries pending annotation operations and refreshes confirmed server annotations. */
  public async retryPersistence(): Promise<void> {
    await this.persistence.retry();
  }

  /** Retries pending vocabulary operations and refreshes confirmed server vocabulary. */
  public async retryVocabularyPersistence(): Promise<void> {
    await this.vocabularyPersistence.retry();
  }

  /** Tears down event listeners, positioning observers, pending lookups, and persistence controllers. */
  public destroy(): void {
    this.destroyed = true;
    this._clearExportFeedbackTimer();
    if (this.suppressMarkClickTimer !== null) {
      clearTimeout(this.suppressMarkClickTimer);
      this.suppressMarkClickTimer = null;
    }
    this._cancelActiveDictionaryLookup();
    this._restoreInertSiblings();
    for (const cleanupFn of this.cleanupCallbacks) {
      cleanupFn();
    }
    this.cleanupCallbacks = [];
    this.eventsBound = false;
    this.persistence.destroy();
    this.vocabularyPersistence.destroy();
  }

  private _renderCoordinatedMarks(): void {
    this.anchoredVocabularyIds = renderProseMarks(
      this.container,
      this.annotations,
      this.vocabularyItems
    );
  }

  private _handlePersistenceStateChange(
    nextAnnotations: Annotation[],
    nextStatus: PersistenceStatus
  ): void {
    const visualAnnotationsChanged =
      nextAnnotations.length !== this.annotations.length ||
      nextAnnotations.some((nextItem, index) => {
        const previousItem = this.annotations[index];
        return (
          !previousItem ||
          previousItem.id !== nextItem.id ||
          previousItem.text !== nextItem.text ||
          previousItem.prefix !== nextItem.prefix ||
          previousItem.suffix !== nextItem.suffix ||
          previousItem.color !== nextItem.color ||
          previousItem.note !== nextItem.note
        );
      });

    this.annotations = nextAnnotations;
    this.persistenceStatus = nextStatus;

    if (visualAnnotationsChanged) {
      this._renderCoordinatedMarks();
    }
    const shouldRerenderNotes = !this.hasRenderedNotesList || visualAnnotationsChanged;
    this.hasRenderedNotesList = true;
    this.updateUI({ rerenderList: shouldRerenderNotes });
  }

  private _handleVocabularyStateChange(
    nextItems: VocabularyItem[],
    nextStatus: PersistenceStatus
  ): void {
    const previousAnchoredIds = new Set(this.anchoredVocabularyIds);
    const visualVocabularyChanged =
      nextItems.length !== this.vocabularyItems.length ||
      nextItems.some((nextItem, index) => {
        const previousItem = this.vocabularyItems[index];
        return (
          !previousItem ||
          previousItem.id !== nextItem.id ||
          previousItem.word !== nextItem.word ||
          previousItem.surfaceText !== nextItem.surfaceText ||
          previousItem.phonetic !== nextItem.phonetic ||
          previousItem.audioUrl !== nextItem.audioUrl ||
          previousItem.contextSentence !== nextItem.contextSentence ||
          previousItem.contextMatchStart !== nextItem.contextMatchStart ||
          previousItem.contextMatchEnd !== nextItem.contextMatchEnd ||
          previousItem.prefix !== nextItem.prefix ||
          previousItem.suffix !== nextItem.suffix ||
          previousItem.meanings.length !== nextItem.meanings.length ||
          previousItem.meanings.some(
            (prevMeaning, meaningIdx) =>
              prevMeaning.partOfSpeech !== nextItem.meanings[meaningIdx]?.partOfSpeech ||
              prevMeaning.definitions.length !== nextItem.meanings[meaningIdx]?.definitions.length ||
              prevMeaning.definitions.some((prevDefinition, definitionIndex) => {
                const nextDefinition = nextItem.meanings[meaningIdx]?.definitions[definitionIndex];
                return (
                  prevDefinition.definition !== nextDefinition?.definition ||
                  prevDefinition.example !== nextDefinition?.example
                );
              })
          )
        );
      });

    this.vocabularyItems = nextItems;
    this.vocabularyStatus = nextStatus;

    if (visualVocabularyChanged) {
      this._renderCoordinatedMarks();
    }
    const anchoringChanged =
      previousAnchoredIds.size !== this.anchoredVocabularyIds.size ||
      Array.from(previousAnchoredIds).some((id) => !this.anchoredVocabularyIds.has(id));
    this._syncDictionarySavedIdWithStore();
    const shouldRerenderVocab =
      !this.hasRenderedVocabList || visualVocabularyChanged || anchoringChanged;
    this.hasRenderedVocabList = true;
    this.updateVocabularyUI({ rerenderList: shouldRerenderVocab });
  }

  private _syncDictionarySavedIdWithStore(): void {
    if (!this.dictionaryAnchor) return;
    const anchor = this.dictionaryAnchor;
    const matchedItem = this.vocabularyItems.find((item) =>
      isSameVocabularyOccurrence(item, {
        surfaceText: anchor.surfaceText,
        prefix: anchor.prefix,
        suffix: anchor.suffix,
      })
    );
    this.dictionaryRootVocabId = matchedItem ? matchedItem.id : null;
    if (this.dictionaryHistory.length === 0) {
      this.dictionaryActiveVocabId = this.dictionaryRootVocabId;
      this._updateDictionarySaveButtonState();
    }
  }

  /** Adds a new annotation, queuing durably in browser storage before syncing to server. */
  public async addAnnotation(color: AnnotationColor, note?: string): Promise<Annotation | null> {
    let quote = this.pendingSelection;
    if (!quote) {
      const selection = window.getSelection();
      if (selection) {
        quote = extractSelectionQuote(selection, this.container);
      }
    }
    if (!quote) return null;

    const nowIso = new Date().toISOString();
    const newAnnotation: Annotation = {
      id: generateAnnotationId(),
      text: quote.text,
      prefix: quote.prefix,
      suffix: quote.suffix,
      color,
      note: note?.trim() || undefined,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const enqueueOutcome = this.persistence.enqueueCreate(newAnnotation);
    if (!enqueueOutcome.ok) {
      return null;
    }

    this.pendingSelection = null;
    window.getSelection()?.removeAllRanges();
    this.hideToolbar();

    await this.persistence.flushQueue();
    return this.annotations.find((item) => item.id === newAnnotation.id) ?? newAnnotation;
  }

  /** Updates an existing annotation's color or note. */
  public async updateAnnotation(
    id: string,
    updates: { color?: AnnotationColor; note?: string }
  ): Promise<boolean> {
    const targetAnnotation = this.annotations.find((a) => a.id === id);
    if (!targetAnnotation) return false;

    const updatedAnnotation: Annotation = {
      ...targetAnnotation,
      color: updates.color ?? targetAnnotation.color,
      updatedAt: new Date().toISOString(),
    };
    if (updates.note !== undefined) {
      const trimmedNote = updates.note.trim();
      if (trimmedNote) {
        updatedAnnotation.note = trimmedNote;
      } else {
        delete updatedAnnotation.note;
      }
    }

    const enqueueOutcome = this.persistence.enqueueUpdate(updatedAnnotation);
    if (!enqueueOutcome.ok) {
      return false;
    }

    this.hideToolbar();
    await this.persistence.flushQueue();
    return true;
  }

  /** Deletes an annotation from durable browser queue and server storage. */
  public async deleteAnnotation(id: string): Promise<boolean> {
    const enqueueOutcome = this.persistence.enqueueDelete(id);
    if (!enqueueOutcome.ok) {
      return false;
    }

    this.hideToolbar();
    await this.persistence.flushQueue();
    return true;
  }

  /** Saves the active root dictionary entry and article occurrence to vocabulary storage. */
  public async saveCurrentDictionaryWord(): Promise<VocabularyItem | null> {
    if (
      this.dictionaryHistory.length > 0 ||
      !this.dictionaryAnchor ||
      !this.dictionaryCurrentEntry ||
      this.dictionaryIsLoading ||
      this.dictionaryIsSaving
    ) {
      return null;
    }

    const selectedMeanings = selectMeaningsForSave(
      this.dictionaryCurrentEntry,
      this.dictionarySelectedSenseKeys
    );
    const nowIso = new Date().toISOString();
    const newItem: VocabularyItem = {
      id: generateVocabularyId(),
      word: this.dictionaryCurrentEntry.word || this.dictionaryAnchor.word,
      surfaceText: this.dictionaryAnchor.surfaceText,
      meanings: selectedMeanings,
      contextSentence: this.dictionaryAnchor.contextSentence,
      contextMatchStart: this.dictionaryAnchor.contextMatchStart,
      contextMatchEnd: this.dictionaryAnchor.contextMatchEnd,
      prefix: this.dictionaryAnchor.prefix,
      suffix: this.dictionaryAnchor.suffix,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (this.dictionaryCurrentEntry.phonetic) {
      newItem.phonetic = this.dictionaryCurrentEntry.phonetic;
    }
    if (this.dictionaryCurrentEntry.audioUrl) {
      newItem.audioUrl = this.dictionaryCurrentEntry.audioUrl;
    }

    this.dictionaryIsSaving = true;
    this._updateDictionarySaveButtonState();

    const enqueueOutcome = this.vocabularyPersistence.enqueueCreate(newItem);
    this.dictionaryIsSaving = false;

    if (!enqueueOutcome.ok) {
      this._announceDictionaryStatus(enqueueOutcome.error);
      this._updateDictionarySaveButtonState();
      return null;
    }

    this.dictionaryRootVocabId = newItem.id;
    this.dictionaryActiveVocabId = newItem.id;
    this.dictionarySelectedSenseKeys.clear();
    this.dictionaryCurrentEntry = {
      ...this.dictionaryCurrentEntry,
      meanings: selectedMeanings,
    };
    this._renderDictionaryEntry(this.dictionaryCurrentEntry);
    this._announceDictionaryStatus(`Saved ${newItem.word} to vocabulary.`);

    await this.vocabularyPersistence.flushQueue();
    return (
      this.vocabularyItems.find(
        (candidate) =>
          candidate.id === (this.dictionaryRootVocabId ?? newItem.id) ||
          isSameVocabularyOccurrence(candidate, newItem)
      ) ?? newItem
    );
  }

  /** Deletes a saved vocabulary item by ID from durable browser queue and server storage. */
  public async deleteVocabularyItem(id: string): Promise<boolean> {
    const enqueueOutcome = this.vocabularyPersistence.enqueueDelete(id);
    if (!enqueueOutcome.ok) {
      this._announceDictionaryStatus(enqueueOutcome.error);
      return false;
    }

    if (this.dictionaryRootVocabId === id) {
      this.dictionaryRootVocabId = null;
    }
    if (this.dictionaryActiveVocabId === id) {
      this.dictionaryActiveVocabId = null;
    }
    this._updateDictionarySaveButtonState();

    await this.vocabularyPersistence.flushQueue();
    return true;
  }

  private _updateCountBadges(
    count: number,
    config: {
      domPrefix: 'notes' | 'vocab';
      singularNoun: string;
      pluralNoun: string;
      tooltipLabel: string;
    }
  ): void {
    const { domPrefix, singularNoun, pluralNoun, tooltipLabel } = config;
    const countText = count === 1 ? `1 ${singularNoun}` : `${count} ${pluralNoun}`;

    const badgeCountElement = document.getElementById(`post-${domPrefix}-count`);
    if (badgeCountElement) {
      badgeCountElement.textContent = countText;
    }
    const badgeButtonElement = document.getElementById(`post-${domPrefix}-toggle`);
    if (badgeButtonElement) {
      badgeButtonElement.setAttribute('data-count', String(count));
    }

    const floatingBadgeElement = document.getElementById(`floating-${domPrefix}-badge`);
    if (floatingBadgeElement) {
      floatingBadgeElement.textContent = String(count);
      floatingBadgeElement.setAttribute('data-count', String(count));
    }
    const floatingToggleElement = document.getElementById(`floating-${domPrefix}-toggle`);
    if (floatingToggleElement) {
      floatingToggleElement.setAttribute('data-count', String(count));
      floatingToggleElement.classList.toggle('is-hidden', count === 0);
    }
    const floatingTooltipElement = document.getElementById(`floating-${domPrefix}-tooltip`);
    if (floatingTooltipElement) {
      floatingTooltipElement.textContent = count === 0 ? tooltipLabel : `${tooltipLabel} (${count})`;
    }

    const drawerCountElement = document.getElementById(`drawer-${domPrefix}-count`);
    if (drawerCountElement) {
      drawerCountElement.textContent = String(count);
    }
  }

  /** Updates header count badges, drawer list cards, and notes persistence status bar. */
  public updateUI(options: { rerenderList?: boolean } = {}): void {
    const count = this.annotations.length;
    this._updateCountBadges(count, {
      domPrefix: 'notes',
      singularNoun: 'note',
      pluralNoun: 'notes',
      tooltipLabel: 'Notes',
    });

    this._updateStatusBarUI(
      'annotations-sync-status',
      'annotations-sync-message',
      'annotations-sync-retry',
      this.persistenceStatus,
      this.activeDrawerTab === 'notes'
    );

    const emptyState = document.getElementById('annotations-empty-state');
    const listElement = document.getElementById('annotations-list');
    const shouldRerenderList = options.rerenderList !== false;

    if (emptyState && listElement && shouldRerenderList) {
      if (count === 0) {
        emptyState.style.display = 'flex';
        listElement.style.display = 'none';
        listElement.innerHTML = '';
      } else {
        emptyState.style.display = 'none';
        listElement.style.display = 'flex';

        listElement.innerHTML = this.annotations
          .map((annotation) => {
            return `
            <div class="annotation-card" data-annotation-id="${annotation.id}" tabindex="0" role="button" aria-label="Jump to highlight">
              <div class="annotation-card-header">
                <span class="annotation-card-color" data-color="${annotation.color}"></span>
                <span class="annotation-card-date">${formatAnnotationDate(annotation.createdAt)}</span>
              </div>
              <blockquote class="annotation-card-quote">“${_escapeHtml(annotation.text)}”</blockquote>
              ${annotation.note ? `<p class="annotation-card-note">${_escapeHtml(annotation.note)}</p>` : ''}
              <div class="annotation-card-actions">
                <button type="button" class="annotation-action-btn delete" data-action="delete" title="Delete highlight" aria-label="Delete">
                  <span>🗑️</span>
                </button>
              </div>
            </div>`;
          })
          .join('');

        listElement.querySelectorAll('.annotation-card').forEach((card) => {
          const id = card.getAttribute('data-annotation-id');
          if (!id) return;

          card.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('[data-action="delete"]')) {
              e.stopPropagation();
              void this.deleteAnnotation(id);
              return;
            }
            this.jumpToHighlight(id);
          });
        });
      }
    }
  }

  private _isControlEnabled(element: HTMLElement | null): element is HTMLElement {
    if (!element) return false;
    if (element.hasAttribute('disabled')) return false;
    if ((element as HTMLButtonElement).disabled === true) return false;
    if (element.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  /** Updates vocabulary counts, dock button, drawer cards, and vocabulary persistence status bar. */
  public updateVocabularyUI(options: { rerenderList?: boolean } = {}): void {
    const count = this.vocabularyItems.length;
    this._updateCountBadges(count, {
      domPrefix: 'vocab',
      singularNoun: 'word',
      pluralNoun: 'words',
      tooltipLabel: 'Vocabulary',
    });

    this._updateStatusBarUI(
      'vocabulary-sync-status',
      'vocabulary-sync-message',
      'vocabulary-sync-retry',
      this.vocabularyStatus,
      this.activeDrawerTab === 'vocabulary'
    );

    const emptyState = document.getElementById('vocabulary-empty-state');
    const listElement = document.getElementById('vocabulary-list');
    const shouldRerenderList = options.rerenderList !== false;

    if (emptyState && listElement && shouldRerenderList) {
      if (count === 0) {
        _setHidden(emptyState, false);
        emptyState.style.display = 'flex';
        _setHidden(listElement, true);
        listElement.style.display = 'none';
        listElement.innerHTML = '';
        if (this.pendingVocabFocusIndex !== null) {
          this.pendingVocabFocusIndex = null;
          const vocabTab = document.getElementById('drawer-tab-vocabulary');
          if (vocabTab && typeof vocabTab.focus === 'function') {
            vocabTab.focus();
          }
        }
      } else {
        const activeElement = document.activeElement as HTMLElement | null;
        let focusedControl: { vocabId: string; action: string } | null = null;
        if (
          activeElement &&
          this.pendingVocabFocusIndex === null &&
          typeof listElement.contains === 'function' &&
          listElement.contains(activeElement)
        ) {
          const activeVocabId = activeElement.getAttribute?.('data-vocab-id');
          const activeAction = activeElement.getAttribute?.('data-action');
          if (activeVocabId && activeAction) {
            focusedControl = { vocabId: activeVocabId, action: activeAction };
          }
        }

        _setHidden(emptyState, true);
        emptyState.style.display = 'none';
        _setHidden(listElement, false);
        listElement.style.display = 'flex';

        listElement.innerHTML = this.vocabularyItems
          .map((item) => {
            const isAnchored = this.anchoredVocabularyIds.has(item.id);
            const excerpt = formatContextExcerpt(
              item.contextSentence,
              item.contextMatchStart,
              item.contextMatchEnd
            );
            const meaningsHtml = item.meanings
              .map((meaning) => {
                const firstDef = meaning.definitions[0]?.definition ?? '';
                const extraDefinitions = meaning.definitions.slice(1);
                const extraDefinitionsHtml =
                  extraDefinitions.length > 0
                    ? `
                      <details class="vocabulary-card-more">
                        <summary class="vocabulary-card-more-toggle">+${extraDefinitions.length} more</summary>
                        <ul class="vocabulary-card-extra-definitions">
                          ${extraDefinitions
                            .map((definitionEntry) => {
                              const exampleHtml = definitionEntry.example
                                ? `<span class="vocabulary-card-example">“${_escapeHtml(definitionEntry.example)}”</span>`
                                : '';
                              return `<li>${_escapeHtml(definitionEntry.definition)}${exampleHtml}</li>`;
                            })
                            .join('')}
                        </ul>
                      </details>`
                    : '';
                return `<li><span class="vocabulary-card-pos">${_escapeHtml(meaning.partOfSpeech)}</span>: ${_escapeHtml(firstDef)}${extraDefinitionsHtml}</li>`;
              })
              .join('');

            return `
            <article class="vocabulary-card" data-vocab-id="${_escapeHtml(item.id)}">
              <div class="vocabulary-card-header">
                <div class="vocabulary-card-title-group">
                  <button
                    type="button"
                    class="vocabulary-card-jump"
                    data-action="vocab-jump"
                    data-vocab-id="${_escapeHtml(item.id)}"
                    ${isAnchored ? '' : 'disabled aria-disabled="true"'}
                  >${_escapeHtml(item.word)}</button>
                  ${item.phonetic ? `<span class="vocabulary-card-phonetic">${_escapeHtml(item.phonetic)}</span>` : ''}
                </div>
                <div class="vocabulary-card-actions">
                  <button
                    type="button"
                    class="annotation-action-btn"
                    data-action="vocab-audio"
                    data-vocab-id="${_escapeHtml(item.id)}"
                    title="Pronounce ${_escapeHtml(item.word)}"
                    aria-label="Listen to pronunciation of ${_escapeHtml(item.word)}"
                  >
                    <span aria-hidden="true">🔊</span>
                  </button>
                  <button
                    type="button"
                    class="annotation-action-btn delete"
                    data-action="vocab-delete"
                    data-vocab-id="${_escapeHtml(item.id)}"
                    title="Remove ${_escapeHtml(item.word)}"
                    aria-label="Remove ${_escapeHtml(item.word)}"
                  >
                    <span aria-hidden="true">🗑️</span>
                  </button>
                </div>
              </div>
              ${isAnchored ? '' : '<span class="vocabulary-card-unavailable">Passage unavailable</span>'}
              <ul class="vocabulary-card-meanings">${meaningsHtml}</ul>
              <blockquote class="vocabulary-card-context">“${_escapeHtml(excerpt)}”</blockquote>
            </article>`;
          })
          .join('');

        listElement.querySelectorAll<HTMLElement>('[data-action="vocab-jump"]').forEach((jumpButton) => {
          jumpButton.addEventListener('click', () => {
            const vocabId = jumpButton.getAttribute('data-vocab-id');
            if (vocabId && !jumpButton.hasAttribute('disabled')) {
              this.jumpToVocabularyWord(vocabId);
            }
          });
        });

        listElement.querySelectorAll<HTMLElement>('[data-action="vocab-audio"]').forEach((audioButton) => {
          audioButton.addEventListener('click', (event) => {
            event.stopPropagation();
            const vocabId = audioButton.getAttribute('data-vocab-id');
            const vocabItem = this.vocabularyItems.find((entry) => entry.id === vocabId);
            if (vocabItem) {
              playWordPronunciation(vocabItem.word, vocabItem.audioUrl);
            }
          });
        });

        listElement.querySelectorAll<HTMLElement>('[data-action="vocab-delete"]').forEach((deleteButton) => {
          deleteButton.addEventListener('click', (event) => {
            event.stopPropagation();
            const vocabId = deleteButton.getAttribute('data-vocab-id');
            if (!vocabId) return;
            const currentIndex = this.vocabularyItems.findIndex((entry) => entry.id === vocabId);
            this.pendingVocabFocusIndex = currentIndex >= 0 ? currentIndex : 0;
            void this.deleteVocabularyItem(vocabId);
          });
        });

        if (this.pendingVocabFocusIndex !== null) {
          const cards = listElement.querySelectorAll<HTMLElement>('.vocabulary-card');
          const clampedIndex = Math.min(this.pendingVocabFocusIndex, cards.length - 1);
          this.pendingVocabFocusIndex = null;
          const targetCard = clampedIndex >= 0 ? cards[clampedIndex] : null;
          const cardCandidates = targetCard
            ? [
                targetCard.querySelector<HTMLElement>('[data-action="vocab-jump"]'),
                targetCard.querySelector<HTMLElement>('[data-action="vocab-audio"]'),
                targetCard.querySelector<HTMLElement>('[data-action="vocab-delete"]'),
              ]
            : [];
          const enabledCardControl = cardCandidates.find((candidate) =>
            this._isControlEnabled(candidate)
          );
          const fallbackTarget =
            document.getElementById('drawer-tab-vocabulary') ??
            document.getElementById('annotations-drawer-close');
          const nextFocusTarget = enabledCardControl ?? fallbackTarget;
          if (nextFocusTarget && typeof nextFocusTarget.focus === 'function') {
            nextFocusTarget.focus();
          }
        } else if (focusedControl) {
          const replacementControl = listElement.querySelector<HTMLElement>(
            `[data-action="${focusedControl.action}"][data-vocab-id="${focusedControl.vocabId}"]`
          );
          const fallbackCardControls = [
            listElement.querySelector<HTMLElement>(
              `[data-action="vocab-audio"][data-vocab-id="${focusedControl.vocabId}"]`
            ),
            listElement.querySelector<HTMLElement>(
              `[data-action="vocab-delete"][data-vocab-id="${focusedControl.vocabId}"]`
            ),
          ];
          const enabledTarget = this._isControlEnabled(replacementControl)
            ? replacementControl
            : (fallbackCardControls.find((candidate) => this._isControlEnabled(candidate)) ??
              document.getElementById('drawer-tab-vocabulary'));
          if (enabledTarget && typeof enabledTarget.focus === 'function') {
            enabledTarget.focus();
          }
        }
      }
    }
  }

  private _updateStatusBarUI(
    barId: string,
    messageId: string,
    retryId: string,
    status: PersistenceStatus,
    panelIsActive: boolean
  ): void {
    const statusBarElement = document.getElementById(barId);
    const statusMessageElement = document.getElementById(messageId);
    const retryButtonElement = document.getElementById(retryId) as
      | (HTMLElement & { disabled?: boolean; hidden?: boolean })
      | null;

    if (!statusBarElement || !statusMessageElement || !retryButtonElement) {
      return;
    }

    const isVisible = status.kind !== 'confirmed';
    const retryHadFocus = document.activeElement === retryButtonElement;

    statusBarElement.setAttribute('data-status', status.kind);
    _setHidden(statusBarElement, !isVisible);
    statusMessageElement.textContent = isVisible ? status.message : '';

    const showRetry = isVisible && status.canRetry;
    const disableRetry = status.kind === 'pending';

    _setHidden(retryButtonElement, !showRetry);
    retryButtonElement.disabled = disableRetry;
    retryButtonElement.setAttribute('aria-disabled', String(disableRetry));

    if (panelIsActive && retryHadFocus && (!showRetry || disableRetry)) {
      const fallbackFocusElement =
        document.getElementById('annotations-drawer-close') ||
        document.getElementById('annotations-drawer');
      if (fallbackFocusElement && typeof fallbackFocusElement.focus === 'function') {
        fallbackFocusElement.focus();
      }
    }
  }

  private _jumpToMarks(selector: string, pulseClass: string): void {
    const marks = this.container.querySelectorAll(selector);
    if (marks.length === 0) return;

    const firstMark = marks[0] as HTMLElement;
    const scrollBehavior = _prefersReducedMotion() ? 'auto' : 'smooth';
    firstMark.scrollIntoView?.({ behavior: scrollBehavior, block: 'center' });

    if (!_prefersReducedMotion()) {
      marks.forEach((mark) => {
        mark.classList.remove(pulseClass);
        void (mark as HTMLElement).offsetWidth;
        mark.classList.add(pulseClass);
      });
    }

    if (window.innerWidth < 768) {
      this.closeDrawer({ restoreFocus: false });
      if (firstMark.hasAttribute('tabindex') && typeof firstMark.focus === 'function') {
        firstMark.focus({ preventScroll: true });
      }
    }
  }

  /** Scrolls smoothly to a highlight and triggers pulse animation. */
  public jumpToHighlight(id: string): void {
    this._jumpToMarks(`mark.annotation-highlight[data-annotation-id="${id}"]`, 'annotation-pulse');
  }

  /** Scrolls smoothly to a circled vocabulary word across all fragments and pulses them. */
  public jumpToVocabularyWord(id: string): void {
    if (!this.anchoredVocabularyIds.has(id)) return;
    this._jumpToMarks(`mark.vocabulary-word[data-vocab-id="${id}"]`, 'vocabulary-pulse');
  }

  private _clearExportFeedbackTimer(): void {
    if (this.exportFeedbackTimer !== null) {
      clearTimeout(this.exportFeedbackTimer);
      this.exportFeedbackTimer = null;
    }
  }

  private _renderExportButtonLabel(): void {
    const exportButton = document.getElementById('drawer-export-btn');
    if (!exportButton) return;
    if (this.activeDrawerTab === 'notes') {
      exportButton.innerHTML = '<span>📋</span> Export Notes';
      exportButton.setAttribute('aria-label', 'Export Notes');
      exportButton.setAttribute('title', 'Export notes and highlights as Markdown');
    } else {
      exportButton.innerHTML = '<span>📋</span> Export Vocabulary';
      exportButton.setAttribute('aria-label', 'Export Vocabulary');
      exportButton.setAttribute('title', 'Export saved vocabulary as Markdown');
    }
  }

  /** Switches between Notes & Highlights and Vocabulary drawer tabs while preserving each panel's state. */
  public switchDrawerTab(tab: DrawerTabId, options?: { focusTab?: boolean }): void {
    this.activeDrawerTab = tab;
    this._clearExportFeedbackTimer();

    const notesTab = document.getElementById('drawer-tab-notes');
    const vocabTab = document.getElementById('drawer-tab-vocabulary');
    const notesPanel = document.getElementById('drawer-panel-notes');
    const vocabPanel = document.getElementById('drawer-panel-vocabulary');

    const isNotes = tab === 'notes';

    if (notesTab) {
      notesTab.setAttribute('aria-selected', isNotes ? 'true' : 'false');
      notesTab.setAttribute('tabindex', isNotes ? '0' : '-1');
    }
    if (vocabTab) {
      vocabTab.setAttribute('aria-selected', isNotes ? 'false' : 'true');
      vocabTab.setAttribute('tabindex', isNotes ? '-1' : '0');
    }

    if (notesPanel) {
      _setHidden(notesPanel, !isNotes);
      if (isNotes) {
        notesPanel.setAttribute('tabindex', '0');
      } else {
        notesPanel.removeAttribute('tabindex');
      }
    }
    if (vocabPanel) {
      _setHidden(vocabPanel, isNotes);
      if (!isNotes) {
        vocabPanel.setAttribute('tabindex', '0');
      } else {
        vocabPanel.removeAttribute('tabindex');
      }
    }

    this._renderExportButtonLabel();

    if (options?.focusTab) {
      const targetTab = isNotes ? notesTab : vocabTab;
      if (targetTab && typeof targetTab.focus === 'function') {
        targetTab.focus();
      }
    }
  }

  public openDrawer(tab?: DrawerTabId, trigger?: HTMLElement | null): void {
    const drawer = document.getElementById('annotations-drawer');
    const backdrop = document.getElementById('annotations-backdrop');
    if (tab) {
      this.switchDrawerTab(tab, { focusTab: false });
    }
    if (!drawer || !backdrop) return;

    const wasAlreadyOpen = drawer.classList.contains('open');
    if (!wasAlreadyOpen) {
      this.drawerTriggerElement =
        trigger ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    }

    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    backdrop.classList.add('open');
    this._syncDrawerModalState(drawer, backdrop);

    const activeTabButton = document.getElementById(
      this.activeDrawerTab === 'vocabulary' ? 'drawer-tab-vocabulary' : 'drawer-tab-notes'
    );
    const focusTarget = activeTabButton || document.getElementById('annotations-drawer-close') || drawer;
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
    }
  }

  public closeDrawer(options: { restoreFocus?: boolean } = {}): void {
    const drawer = document.getElementById('annotations-drawer');
    const backdrop = document.getElementById('annotations-backdrop');
    if (drawer && backdrop) {
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
      drawer.removeAttribute('aria-modal');
      backdrop.classList.remove('open');
    }
    this._restoreInertSiblings();
    const triggerToRestore = this.drawerTriggerElement;
    this.drawerTriggerElement = null;
    if (
      options.restoreFocus !== false &&
      triggerToRestore &&
      typeof triggerToRestore.focus === 'function'
    ) {
      triggerToRestore.focus();
    }
  }

  public toggleDrawer(tab?: DrawerTabId, trigger?: HTMLElement | null): void {
    const drawer = document.getElementById('annotations-drawer');
    if (drawer && drawer.classList.contains('open')) {
      if (tab && tab !== this.activeDrawerTab) {
        this.switchDrawerTab(tab, { focusTab: false });
      } else {
        this.closeDrawer();
      }
    } else {
      this.openDrawer(tab, trigger);
    }
  }

  private _syncDrawerModalState(drawer: HTMLElement, backdrop: HTMLElement): void {
    if (window.innerWidth < 768) {
      drawer.setAttribute('aria-modal', 'true');
      this._applyMobileModalInertness(drawer, backdrop);
    } else {
      drawer.removeAttribute('aria-modal');
      this._restoreInertSiblings();
    }
  }

  private _applyMobileModalInertness(drawer: HTMLElement, backdrop: HTMLElement): void {
    this._restoreInertSiblings();
    let currentElement: HTMLElement | null = drawer;
    while (currentElement && currentElement.parentElement) {
      const parentElement: HTMLElement | null = currentElement.parentElement;
      for (const siblingNode of Array.from(parentElement.childNodes ?? []) as Node[]) {
        if (siblingNode.nodeType !== Node.ELEMENT_NODE) continue;
        const siblingElement = siblingNode as HTMLElement;
        if (
          siblingElement === currentElement ||
          siblingElement === drawer ||
          siblingElement === backdrop
        ) {
          continue;
        }
        if (!siblingElement.hasAttribute('inert')) {
          siblingElement.setAttribute('inert', '');
          (siblingElement as HTMLElement & { inert?: boolean }).inert = true;
          this.inertSiblings.push(siblingElement);
        }
      }
      if (parentElement.tagName?.toUpperCase() === 'BODY') {
        break;
      }
      currentElement = parentElement;
    }
  }

  private _restoreInertSiblings(): void {
    for (const element of this.inertSiblings) {
      element.removeAttribute('inert');
      (element as HTMLElement & { inert?: boolean }).inert = false;
    }
    this.inertSiblings = [];
  }

  private _isDictionaryOpen(): boolean {
    const popover = document.getElementById('dictionary-popover');
    if (!popover) return false;
    const isHidden =
      popover.hasAttribute('hidden') ||
      (popover as HTMLElement & { hidden?: boolean }).hidden === true;
    return !isHidden;
  }

  private _cancelActiveDictionaryLookup(): void {
    this.dictionaryRequestId += 1;
    if (this.dictionaryAbortController) {
      this.dictionaryAbortController.abort();
      this.dictionaryAbortController = null;
    }
    this.dictionaryIsLoading = false;
  }

  private _dismissDictionaryPopover(restoreFocus: boolean): void {
    const wasOpen = this._isDictionaryOpen();
    this.dictionarySessionId += 1;
    this._cancelActiveDictionaryLookup();

    const invoker = this.dictionaryInvokerElement;
    const savedVocabIdForFocus = this.dictionaryRootVocabId ?? this.dictionaryActiveVocabId;
    this.dictionaryHistory = [];
    this.dictionaryAnchor = null;
    this.dictionaryAnchorRect = null;
    this.dictionaryRootVocabId = null;
    this.dictionaryActiveVocabId = null;
    this.dictionaryCurrentWord = null;
    this.dictionaryCurrentEntry = null;
    this.dictionarySelectedSenseKeys.clear();
    this.dictionaryIsSaving = false;
    this.dictionaryInvokerElement = null;

    const popover = document.getElementById('dictionary-popover');
    _setHidden(popover, true);

    if (restoreFocus && wasOpen) {
      this._restoreDictionaryFocus(invoker, savedVocabIdForFocus);
    }
  }

  private _restoreDictionaryFocus(
    invoker: HTMLElement | null,
    savedVocabId: string | null = null
  ): void {
    if (invoker && this.container.contains(invoker) && typeof invoker.focus === 'function') {
      invoker.focus();
      return;
    }
    const vocabId = invoker?.getAttribute('data-vocab-id') ?? savedVocabId;
    if (vocabId) {
      const replacementMark = this.container.querySelector(
        `mark.vocabulary-word[data-vocab-id="${vocabId}"]`
      ) as HTMLElement | null;
      if (replacementMark && typeof replacementMark.focus === 'function') {
        replacementMark.focus();
        return;
      }
    }
    if (typeof this.container.focus === 'function') {
      if (!this.container.hasAttribute('tabindex')) {
        this.container.setAttribute('tabindex', '-1');
      }
      this.container.focus();
    }
  }

  private _announceDictionaryStatus(message: string): void {
    const liveStatus = document.getElementById('dictionary-live-status');
    if (liveStatus) {
      liveStatus.textContent = message;
    }
  }

  private _toDocumentRect(rect: AnchorBoundingRect): AnchorBoundingRect {
    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;
    return {
      top: rect.top + scrollY,
      bottom: rect.bottom + scrollY,
      left: rect.left + scrollX,
      right: rect.right + scrollX,
      width: rect.width,
      height: rect.height,
    };
  }

  private _focusDictionaryHeading(): void {
    const headingElement = document.getElementById('dictionary-word');
    if (headingElement && typeof headingElement.focus === 'function') {
      headingElement.focus();
      return;
    }
    const popover = document.getElementById('dictionary-popover');
    if (popover && typeof popover.focus === 'function') {
      popover.focus();
    }
  }

  private _showDictionaryPopover(rect: AnchorBoundingRect): void {
    const popover = document.getElementById('dictionary-popover');
    if (!popover) return;
    this.dictionaryAnchorRect = this._toDocumentRect(rect);
    _setHidden(popover, false);
    this._positionDictionaryPopover();
    this._focusDictionaryHeading();
  }

  private _positionDictionaryPopover(): void {
    const popover = document.getElementById('dictionary-popover');
    const initialDocRect = this.dictionaryAnchorRect;
    if (!popover || !initialDocRect || !this._isDictionaryOpen()) return;

    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;

    let docRect = initialDocRect;
    const liveVocabId =
      this.dictionaryHistory.length === 0
        ? (this.dictionaryActiveVocabId ?? this.dictionaryRootVocabId)
        : null;
    if (liveVocabId) {
      const liveMark = this.container.querySelector(
        `mark.vocabulary-word[data-vocab-id="${liveVocabId}"]`
      ) as HTMLElement | null;
      if (liveMark && typeof liveMark.getBoundingClientRect === 'function') {
        docRect = this._toDocumentRect(liveMark.getBoundingClientRect());
      }
    }

    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;

    const popoverWidth = Math.min(popover.offsetWidth || 380, viewportWidth - 24);
    const popoverHeight = Math.min(popover.offsetHeight || 280, viewportHeight - 32);

    const viewportTop = docRect.top - scrollY;
    const viewportBottom = docRect.bottom - scrollY;

    let topPosition = docRect.bottom + 10;
    if (viewportBottom + popoverHeight + 16 > viewportHeight && viewportTop > popoverHeight + 16) {
      topPosition = docRect.top - popoverHeight - 10;
    }
    topPosition = Math.max(
      scrollY + 12,
      Math.min(scrollY + Math.max(12, viewportHeight - popoverHeight - 12), topPosition)
    );

    let leftPosition = docRect.left + docRect.width / 2 - popoverWidth / 2;
    leftPosition = Math.max(
      scrollX + 12,
      Math.min(scrollX + Math.max(12, viewportWidth - popoverWidth - 12), leftPosition)
    );

    popover.style.top = `${Math.round(topPosition)}px`;
    popover.style.left = `${Math.round(leftPosition)}px`;
  }

  private _renderDictionaryHeader(): void {
    const wordElement = document.getElementById('dictionary-word');
    const phoneticElement = document.getElementById('dictionary-phonetic');
    const audioButton = document.getElementById('dictionary-audio-btn');
    const backButton = document.getElementById('dictionary-back-btn');
    const sourceLink = document.getElementById('dictionary-source-link') as HTMLAnchorElement | null;

    const activeWord = this.dictionaryCurrentEntry?.word ?? this.dictionaryCurrentWord ?? '';
    if (wordElement) {
      wordElement.textContent = activeWord;
    }

    if (phoneticElement) {
      const phoneticText = this.dictionaryCurrentEntry?.phonetic;
      phoneticElement.textContent = phoneticText ?? '';
      _setHidden(phoneticElement, !phoneticText);
    }

    const canShowAudio =
      Boolean(activeWord) && !this.dictionaryIsLoading && Boolean(this.dictionaryCurrentEntry);
    _setHidden(audioButton, !canShowAudio);

    _setHidden(backButton, this.dictionaryHistory.length === 0);

    if (sourceLink && activeWord) {
      sourceLink.href = this.dictionaryCurrentEntry?.sourceUrl || buildWiktionaryUrl(activeWord);
    }
  }

  private _updateDictionarySaveButtonState(): void {
    const saveButton = document.getElementById('dictionary-save-word-btn') as
      | (HTMLElement & { disabled?: boolean; hidden?: boolean })
      | null;
    const savedBadge = document.getElementById('dictionary-saved-badge');
    const removeButton = document.getElementById('dictionary-remove-word-btn') as
      | (HTMLElement & { disabled?: boolean; hidden?: boolean })
      | null;
    const synonymNotice = document.getElementById('dictionary-synonym-notice');
    const footerHint = document.getElementById('dictionary-footer-hint');
    if (!saveButton) return;

    const isSynonymView = this.dictionaryHistory.length > 0;
    const isSavedView = !isSynonymView && Boolean(this.dictionaryActiveVocabId);
    const shouldHideSaveButton = isSynonymView || isSavedView;
    const shouldHideRemoveButton = !isSavedView;
    const activeElement = document.activeElement;

    if (
      (shouldHideSaveButton && activeElement === saveButton) ||
      (shouldHideRemoveButton && removeButton && activeElement === removeButton)
    ) {
      this._focusDictionaryHeading();
    }

    _setHidden(saveButton, shouldHideSaveButton);
    _setHidden(savedBadge, !isSavedView);
    _setHidden(removeButton, shouldHideRemoveButton);
    _setHidden(synonymNotice, !isSynonymView);

    if (footerHint) {
      if (isSynonymView) {
        footerHint.textContent = 'Synonym lookup — return to article word to save';
      } else if (isSavedView) {
        footerHint.textContent = 'Saved in Vocabulary';
      } else {
        footerHint.textContent = 'Click a definition to save only that meaning';
      }
    }

    if (removeButton) {
      removeButton.disabled = !isSavedView || this.dictionaryIsSaving;
    }

    if (shouldHideSaveButton) {
      saveButton.disabled = true;
      return;
    }

    const selectedCount = this.dictionarySelectedSenseKeys.size;
    saveButton.textContent =
      selectedCount > 0 ? `+ Save Selected (${selectedCount})` : '+ Save Word';

    const canSave =
      Boolean(this.dictionaryAnchor) &&
      Boolean(this.dictionaryCurrentEntry) &&
      !this.dictionaryIsLoading &&
      !this.dictionaryIsSaving;
    saveButton.disabled = !canSave;
  }

  private _renderDictionaryLoadingState(word: string): void {
    const body = document.getElementById('dictionary-body');
    if (body) {
      body.innerHTML = `
        <div class="dictionary-loading">
          <p style="margin: 0;">Looking up “${_escapeHtml(word)}”…</p>
          <div class="dictionary-skeleton-line" style="width: 82%;"></div>
          <div class="dictionary-skeleton-line" style="width: 94%;"></div>
          <div class="dictionary-skeleton-line" style="width: 68%;"></div>
        </div>`;
    }
    this._renderDictionaryHeader();
    this._updateDictionarySaveButtonState();
    this._announceDictionaryStatus(`Looking up ${word}`);
    this._positionDictionaryPopover();
  }

  private _renderDictionaryErrorOrMissState(
    word: string,
    message: string,
    isNetworkError: boolean
  ): void {
    const body = document.getElementById('dictionary-body');
    const wiktionaryHref = buildWiktionaryUrl(word);
    if (body) {
      body.innerHTML = `
        <div class="dictionary-empty-state">
          <p>${_escapeHtml(message)}</p>
          <div style="display: flex; flex-wrap: wrap; gap: 8px;">
            ${isNetworkError ? '<button type="button" class="dictionary-retry-btn" id="dictionary-lookup-retry-btn">Retry</button>' : ''}
            <a class="dictionary-external-link" href="${_escapeHtml(wiktionaryHref)}" target="_blank" rel="noopener noreferrer">Look up on Wiktionary ↗</a>
          </div>
        </div>`;
      const retryLookupButton = body.querySelector('#dictionary-lookup-retry-btn');
      if (retryLookupButton) {
        retryLookupButton.addEventListener('click', () => {
          this._focusDictionaryHeading();
          void this._runDictionaryLookup(word);
        });
      }
    }
    this._renderDictionaryHeader();
    this._updateDictionarySaveButtonState();
    this._announceDictionaryStatus(message);
    this._positionDictionaryPopover();
  }

  private _renderDictionaryEntry(entry: DictionaryEntry): void {
    this.dictionaryCurrentEntry = entry;
    this.dictionaryCurrentWord = entry.word;
    const body = document.getElementById('dictionary-body');
    const isSelectable = this.dictionaryHistory.length === 0 && !this.dictionaryActiveVocabId;

    if (body) {
      body.innerHTML = entry.meanings
        .map((meaning, meaningIndex) => {
          const defsHtml = meaning.definitions
            .map((definitionItem, definitionIndex) => {
              const senseKey = `${meaningIndex}:${definitionIndex}`;
              const isChecked = this.dictionarySelectedSenseKeys.has(senseKey);
              const defSynonyms = definitionItem.synonyms ?? [];
              const synonymChips = defSynonyms
                .slice(0, 6)
                .map(
                  (synonym) =>
                    `<button type="button" class="dictionary-synonym-chip" data-synonym="${_escapeHtml(synonym)}">${_escapeHtml(synonym)}</button>`
                )
                .join('');

              return `
                <div class="dictionary-definition-block">
                  ${
                    isSelectable
                      ? `<label class="dictionary-definition-item">
                          <input
                            type="checkbox"
                            class="dictionary-definition-checkbox"
                            data-sense-key="${senseKey}"
                            ${isChecked ? 'checked' : ''}
                          />
                          <span class="dictionary-definition-content">
                            <span>${_escapeHtml(definitionItem.definition)}</span>
                            ${definitionItem.example ? `<span class="dictionary-definition-example">“${_escapeHtml(definitionItem.example)}”</span>` : ''}
                          </span>
                        </label>`
                      : `<div class="dictionary-definition-item" style="cursor: default;">
                          <span class="dictionary-definition-content">
                            <span>${_escapeHtml(definitionItem.definition)}</span>
                            ${definitionItem.example ? `<span class="dictionary-definition-example">“${_escapeHtml(definitionItem.example)}”</span>` : ''}
                          </span>
                        </div>`
                  }
                  ${synonymChips ? `<div class="dictionary-synonyms">${synonymChips}</div>` : ''}
                </div>`;
            })
            .join('');

          const meaningSynonyms = meaning.synonyms ?? [];
          const meaningChipsHtml = meaningSynonyms
            .slice(0, 8)
            .map(
              (synonym) =>
                `<button type="button" class="dictionary-synonym-chip" data-synonym="${_escapeHtml(synonym)}">${_escapeHtml(synonym)}</button>`
            )
            .join('');

          return `
            <section class="dictionary-meaning-group">
              <span class="dictionary-pos-badge">${_escapeHtml(meaning.partOfSpeech)}</span>
              ${defsHtml}
              ${meaningChipsHtml ? `<div class="dictionary-synonyms">${meaningChipsHtml}</div>` : ''}
            </section>`;
        })
        .join('');

      body.querySelectorAll<HTMLInputElement>('.dictionary-definition-checkbox').forEach((checkbox) => {
        checkbox.addEventListener('change', () => {
          const senseKey = checkbox.getAttribute('data-sense-key');
          if (!senseKey) return;
          if (checkbox.checked) {
            this.dictionarySelectedSenseKeys.add(senseKey);
          } else {
            this.dictionarySelectedSenseKeys.delete(senseKey);
          }
          this._updateDictionarySaveButtonState();
        });
      });

      body.querySelectorAll<HTMLElement>('.dictionary-synonym-chip').forEach((chipButton) => {
        chipButton.addEventListener('click', () => {
          const synonymWord = chipButton.getAttribute('data-synonym');
          if (synonymWord) {
            void this.navigateToDictionarySynonym(synonymWord);
          }
        });
      });
    }

    this._renderDictionaryHeader();
    this._updateDictionarySaveButtonState();
    this._announceDictionaryStatus(`Loaded definitions for ${entry.word}`);
    this._positionDictionaryPopover();
  }

  private async _runDictionaryLookup(word: string): Promise<void> {
    this._cancelActiveDictionaryLookup();

    const sessionId = this.dictionarySessionId;
    const requestId = this.dictionaryRequestId;
    const abortController = new AbortController();
    this.dictionaryAbortController = abortController;
    this.dictionaryCurrentWord = word;
    this.dictionaryCurrentEntry = null;
    this.dictionaryIsLoading = true;

    this._renderDictionaryLoadingState(word);

    const lookupResult = await lookupDictionaryWord(word, { signal: abortController.signal });
    if (this.destroyed || sessionId !== this.dictionarySessionId || requestId !== this.dictionaryRequestId) {
      return;
    }

    this.dictionaryAbortController = null;
    this.dictionaryIsLoading = false;

    if (lookupResult.status === 'aborted') {
      return;
    }

    if (lookupResult.status === 'ok') {
      this._renderDictionaryEntry(lookupResult.entry);
      return;
    }

    if (lookupResult.status === 'not-found') {
      this._renderDictionaryErrorOrMissState(
        lookupResult.word,
        `No dictionary entry found for “${lookupResult.word}”`,
        false
      );
      return;
    }

    this._renderDictionaryErrorOrMissState(
      lookupResult.word,
      `Could not look up “${lookupResult.word}”: ${lookupResult.message}`,
      true
    );
  }

  /** Navigates in-place to a synonym while preserving the original article anchor without saving synonyms. */
  public async navigateToDictionarySynonym(rawSynonym: string): Promise<void> {
    const normalizedSynonym = normalizeLookupWord(rawSynonym);
    if (!normalizedSynonym || !this._isDictionaryOpen()) return;

    this.dictionaryHistory.push({
      word: this.dictionaryCurrentEntry?.word ?? this.dictionaryCurrentWord ?? '',
      entry: this.dictionaryCurrentEntry,
    });
    this.dictionaryActiveVocabId = null;
    this.dictionarySelectedSenseKeys.clear();
    this._focusDictionaryHeading();
    await this._runDictionaryLookup(normalizedSynonym);
  }

  /** Navigates back to the previous dictionary word and restores saved state only at the root occurrence. */
  public navigateDictionaryBack(): void {
    const previousFrame = this.dictionaryHistory.pop();
    if (!previousFrame) return;

    this._cancelActiveDictionaryLookup();
    this.dictionarySelectedSenseKeys.clear();
    this.dictionaryCurrentWord = previousFrame.word;
    this.dictionaryCurrentEntry = previousFrame.entry;

    if (this.dictionaryHistory.length === 0) {
      this.dictionaryActiveVocabId = this.dictionaryRootVocabId;
    } else {
      this.dictionaryActiveVocabId = null;
    }

    this._focusDictionaryHeading();
    if (previousFrame.entry) {
      this._renderDictionaryEntry(previousFrame.entry);
    } else if (previousFrame.word) {
      void this._runDictionaryLookup(previousFrame.word);
    }
  }

  private _resetDictionarySession(anchor: VocabularyAnchor, invoker: HTMLElement | null): void {
    this.activeAnnotationId = null;
    this.pendingSelection = null;
    this.hideToolbar();

    this.dictionarySessionId += 1;
    this._cancelActiveDictionaryLookup();
    this.dictionaryHistory = [];
    this.dictionarySelectedSenseKeys.clear();
    this.dictionaryInvokerElement = invoker;
    this.dictionaryAnchor = anchor;
  }

  private _openSavedDictionaryEntry(savedItem: VocabularyItem, boundingRect: AnchorBoundingRect): void {
    this.dictionaryRootVocabId = savedItem.id;
    this.dictionaryActiveVocabId = savedItem.id;
    this.dictionaryCurrentWord = savedItem.word;
    this.dictionaryCurrentEntry = {
      word: savedItem.word,
      phonetic: savedItem.phonetic,
      audioUrl: savedItem.audioUrl,
      meanings: savedItem.meanings,
    };
    this._showDictionaryPopover(boundingRect);
    this._renderDictionaryEntry(this.dictionaryCurrentEntry);
  }

  /** Opens the dictionary popover for a newly selected word or existing occurrence in #prose-content. */
  public openDictionaryForSelection(selection: Selection, range: Range): boolean {
    const rawSelectionText = range.toString();
    const normalizedWord = normalizeLookupWord(rawSelectionText);
    if (!normalizedWord) return false;

    const quote = extractSelectionQuote(selection, this.container);
    if (!quote || !quote.text.trim()) return false;

    const leadingWsLength = quote.text.length - quote.text.trimStart().length;
    const trailingWsLength = quote.text.length - quote.text.trimEnd().length;
    const trimmedSurfaceText = quote.text.slice(
      leadingWsLength,
      quote.text.length - trailingWsLength
    );
    const adjustedPrefix = (quote.prefix + quote.text.slice(0, leadingWsLength)).slice(
      -CONTEXT_LENGTH
    );
    const adjustedSuffix = (
      quote.text.slice(quote.text.length - trailingWsLength) + quote.suffix
    ).slice(0, CONTEXT_LENGTH);

    const sentenceContext = captureRangeSentenceContext(range, this.container, quote.text);
    const rawMatchedSlice = sentenceContext.contextSentence.slice(
      sentenceContext.contextMatchStart,
      sentenceContext.contextMatchEnd
    );
    const matchLeadingWs = rawMatchedSlice.length - rawMatchedSlice.trimStart().length;
    const matchTrailingWs = rawMatchedSlice.length - rawMatchedSlice.trimEnd().length;
    const adjustedContextMatchStart = sentenceContext.contextMatchStart + matchLeadingWs;
    const adjustedContextMatchEnd = Math.max(
      adjustedContextMatchStart,
      sentenceContext.contextMatchEnd - matchTrailingWs
    );

    const boundingRect = range.getBoundingClientRect?.() ?? {
      top: 0,
      left: 0,
      bottom: 24,
      right: 80,
      width: 80,
      height: 24,
    };

    this._resetDictionarySession(
      {
        slug: this.slug,
        surfaceText: trimmedSurfaceText,
        word: normalizedWord,
        prefix: adjustedPrefix,
        suffix: adjustedSuffix,
        contextSentence: sentenceContext.contextSentence,
        contextMatchStart: adjustedContextMatchStart,
        contextMatchEnd: adjustedContextMatchEnd,
      },
      null
    );

    const existingSavedItem = this.vocabularyItems.find((item) =>
      isSameVocabularyOccurrence(item, {
        surfaceText: trimmedSurfaceText,
        prefix: adjustedPrefix,
        suffix: adjustedSuffix,
      })
    );

    if (existingSavedItem) {
      this._openSavedDictionaryEntry(existingSavedItem, boundingRect);
      return true;
    }

    this.dictionaryRootVocabId = null;
    this.dictionaryActiveVocabId = null;
    this._showDictionaryPopover(boundingRect);
    void this._runDictionaryLookup(normalizedWord);
    return true;
  }

  /** Reopens the dictionary popover from an already saved circled word without overwriting saved senses. */
  public openSavedVocabularyPopover(vocabId: string, invoker?: HTMLElement | null): boolean {
    const savedItem = this.vocabularyItems.find((entry) => entry.id === vocabId);
    if (!savedItem) return false;

    this._resetDictionarySession(
      {
        slug: this.slug,
        surfaceText: savedItem.surfaceText,
        word: savedItem.word,
        prefix: savedItem.prefix,
        suffix: savedItem.suffix,
        contextSentence: savedItem.contextSentence,
        contextMatchStart: savedItem.contextMatchStart,
        contextMatchEnd: savedItem.contextMatchEnd,
      },
      invoker ?? null
    );

    const boundingRect = invoker?.getBoundingClientRect?.() ?? {
      top: 0,
      left: 0,
      bottom: 24,
      right: 80,
      width: 80,
      height: 24,
    };
    this._openSavedDictionaryEntry(savedItem, boundingRect);
    return true;
  }

  private positionToolbar(rect: AnchorBoundingRect): void {
    const toolbar = document.getElementById('annotation-toolbar');
    if (!toolbar) return;

    toolbar.classList.add('visible');
    const toolbarWidth = toolbar.offsetWidth || 240;
    const toolbarHeight = toolbar.offsetHeight || 44;

    let topPosition = rect.top + window.scrollY - toolbarHeight - 10;
    if (topPosition < window.scrollY + 10) {
      topPosition = rect.bottom + window.scrollY + 10;
    }

    let leftPosition = rect.left + window.scrollX + rect.width / 2 - toolbarWidth / 2;
    leftPosition = Math.max(12, Math.min(window.innerWidth - toolbarWidth - 12, leftPosition));

    toolbar.style.top = `${Math.round(topPosition)}px`;
    toolbar.style.left = `${Math.round(leftPosition)}px`;
  }

  private hideToolbar(): void {
    const toolbar = document.getElementById('annotation-toolbar');
    if (!toolbar) return;
    toolbar.classList.remove('visible');
    this.activeAnnotationId = null;

    const noteContainer = document.getElementById('toolbar-note-container');
    if (noteContainer) noteContainer.style.display = 'none';

    const noteInput = document.getElementById('toolbar-note-input') as HTMLTextAreaElement | null;
    if (noteInput) noteInput.value = '';

    const deleteButton = document.getElementById('toolbar-delete-btn');
    if (deleteButton) deleteButton.style.display = 'none';

    toolbar.querySelectorAll('.annotation-color-btn').forEach((colorButton) => {
      colorButton.classList.remove('active');
    });
  }

  private _openHighlightToolbarForSelection(selection: Selection, range: Range): void {
    const quote = extractSelectionQuote(selection, this.container);
    if (!quote) return;

    this._dismissDictionaryPopover(false);
    this.activeAnnotationId = null;
    this.pendingSelection = quote;

    const boundingRect = range.getBoundingClientRect?.() ?? {
      top: 0,
      left: 0,
      bottom: 24,
      right: 80,
      width: 80,
      height: 24,
    };
    this.positionToolbar(boundingRect);

    const toolbar = document.getElementById('annotation-toolbar');
    const deleteButton = document.getElementById('toolbar-delete-btn');
    if (deleteButton) deleteButton.style.display = 'none';
    toolbar
      ?.querySelectorAll('.annotation-color-btn')
      .forEach((colorButton) => colorButton.classList.remove('active'));
  }

  private _armMarkClickSuppression(): void {
    this.suppressNextMarkClick = true;
    if (this.suppressMarkClickTimer !== null) {
      clearTimeout(this.suppressMarkClickTimer);
    }
    this.suppressMarkClickTimer = setTimeout(() => {
      this.suppressNextMarkClick = false;
      this.suppressMarkClickTimer = null;
    }, 0);
  }

  private _addManagedListener(
    target: {
      addEventListener(type: string, listener: EventListener): void;
      removeEventListener(type: string, listener: EventListener): void;
    },
    eventType: string,
    listener: EventListener
  ): void {
    target.addEventListener(eventType, listener);
    this.cleanupCallbacks.push(() => {
      target.removeEventListener(eventType, listener);
    });
  }

  private bindEvents(): void {
    const toolbar = document.getElementById('annotation-toolbar');
    const noteContainer = document.getElementById('toolbar-note-container');
    const noteInput = document.getElementById('toolbar-note-input') as HTMLTextAreaElement | null;
    const addNoteButton = document.getElementById('toolbar-add-note-btn');
    const cancelNoteButton = document.getElementById('toolbar-note-cancel');
    const saveNoteButton = document.getElementById('toolbar-note-save');
    const deleteButton = document.getElementById('toolbar-delete-btn');

    const headerNotesButton = document.getElementById('post-notes-toggle');
    const headerVocabButton = document.getElementById('post-vocab-toggle');
    const floatingNotesButton = document.getElementById('floating-notes-toggle');
    const floatingVocabButton = document.getElementById('floating-vocab-toggle');
    const drawerCloseButton = document.getElementById('annotations-drawer-close');
    const retryNotesSyncButton = document.getElementById('annotations-sync-retry');
    const retryVocabSyncButton = document.getElementById('vocabulary-sync-retry');
    const backdrop = document.getElementById('annotations-backdrop');
    const exportButton = document.getElementById('drawer-export-btn');
    const notesTabButton = document.getElementById('drawer-tab-notes');
    const vocabTabButton = document.getElementById('drawer-tab-vocabulary');
    const tablistElement = document.querySelector('.annotations-drawer-tabs');

    const dictionaryPopover = document.getElementById('dictionary-popover');
    const dictionaryCloseButton = document.getElementById('dictionary-close-btn');
    const dictionaryBackButton = document.getElementById('dictionary-back-btn');
    const dictionaryAudioButton = document.getElementById('dictionary-audio-btn');
    const dictionarySaveButton = document.getElementById('dictionary-save-word-btn');
    const dictionaryRemoveButton = document.getElementById('dictionary-remove-word-btn');

    if (headerNotesButton) {
      this._addManagedListener(headerNotesButton, 'click', () => {
        this.toggleDrawer('notes', headerNotesButton);
      });
    }
    if (headerVocabButton) {
      this._addManagedListener(headerVocabButton, 'click', () => {
        this.toggleDrawer('vocabulary', headerVocabButton);
      });
    }
    if (floatingNotesButton) {
      this._addManagedListener(floatingNotesButton, 'click', () => {
        this.toggleDrawer('notes', floatingNotesButton);
      });
    }
    if (floatingVocabButton) {
      this._addManagedListener(floatingVocabButton, 'click', () => {
        this.toggleDrawer('vocabulary', floatingVocabButton);
      });
    }
    if (drawerCloseButton) {
      this._addManagedListener(drawerCloseButton, 'click', () => {
        this.closeDrawer();
      });
    }
    if (notesTabButton) {
      this._addManagedListener(notesTabButton, 'click', () => {
        this.switchDrawerTab('notes', { focusTab: false });
      });
    }
    if (vocabTabButton) {
      this._addManagedListener(vocabTabButton, 'click', () => {
        this.switchDrawerTab('vocabulary', { focusTab: false });
      });
    }
    if (tablistElement) {
      this._addManagedListener(tablistElement, 'keydown', (rawEvent) => {
        const keyEvent = rawEvent as KeyboardEvent;
        if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowLeft') {
          keyEvent.preventDefault();
          const nextTab: DrawerTabId = this.activeDrawerTab === 'notes' ? 'vocabulary' : 'notes';
          this.switchDrawerTab(nextTab, { focusTab: true });
        } else if (keyEvent.key === 'Home') {
          keyEvent.preventDefault();
          this.switchDrawerTab('notes', { focusTab: true });
        } else if (keyEvent.key === 'End') {
          keyEvent.preventDefault();
          this.switchDrawerTab('vocabulary', { focusTab: true });
        }
      });
    }

    if (retryNotesSyncButton) {
      this._addManagedListener(retryNotesSyncButton, 'click', () => {
        void this.retryPersistence();
      });
    }
    if (retryVocabSyncButton) {
      this._addManagedListener(retryVocabSyncButton, 'click', () => {
        void this.retryVocabularyPersistence();
      });
    }
    if (backdrop) {
      this._addManagedListener(backdrop, 'click', () => {
        this.closeDrawer();
      });
    }
    if (exportButton) {
      this._addManagedListener(exportButton, 'click', () => {
        const title = document.querySelector('h1.post-title')?.textContent?.trim() || 'Article';
        const markdownContent =
          this.activeDrawerTab === 'vocabulary'
            ? formatVocabularyAsMarkdown(title, this.vocabularyItems)
            : formatAnnotationsAsMarkdown(title, this.annotations);

        void navigator?.clipboard?.writeText?.(markdownContent).then(() => {
          this._clearExportFeedbackTimer();
          exportButton.innerHTML = '<span>✅</span> Copied!';
          this.exportFeedbackTimer = setTimeout(() => {
            this.exportFeedbackTimer = null;
            if (!this.destroyed) {
              this._renderExportButtonLabel();
            }
          }, 2000);
        });
      });
    }

    if (dictionaryCloseButton) {
      this._addManagedListener(dictionaryCloseButton, 'click', () => {
        this._dismissDictionaryPopover(true);
      });
    }
    if (dictionaryBackButton) {
      this._addManagedListener(dictionaryBackButton, 'click', () => {
        this.navigateDictionaryBack();
      });
    }
    if (dictionaryAudioButton) {
      this._addManagedListener(dictionaryAudioButton, 'click', () => {
        const word = this.dictionaryCurrentEntry?.word ?? this.dictionaryCurrentWord;
        if (word) {
          playWordPronunciation(word, this.dictionaryCurrentEntry?.audioUrl);
        }
      });
    }
    if (dictionarySaveButton) {
      this._addManagedListener(dictionarySaveButton, 'click', () => {
        if (!this.dictionaryActiveVocabId && this.dictionaryHistory.length === 0) {
          void this.saveCurrentDictionaryWord();
        }
      });
    }
    if (dictionaryRemoveButton) {
      this._addManagedListener(dictionaryRemoveButton, 'click', () => {
        if (!this.dictionaryActiveVocabId || this.dictionaryHistory.length > 0) return;
        const vocabId = this.dictionaryActiveVocabId;
        const sessionId = this.dictionarySessionId;
        void this.deleteVocabularyItem(vocabId).then((deleted) => {
          if (deleted && sessionId === this.dictionarySessionId) {
            this._dismissDictionaryPopover(true);
          }
        });
      });
    }

    // Topmost overlay dismissal on Escape
    this._addManagedListener(document, 'keydown', (rawEvent) => {
      const keyEvent = rawEvent as KeyboardEvent;
      if (keyEvent.key !== 'Escape') return;

      if (this._isDictionaryOpen()) {
        this._dismissDictionaryPopover(true);
        return;
      }
      if (toolbar && toolbar.classList.contains('visible')) {
        this.hideToolbar();
        return;
      }
      const drawer = document.getElementById('annotations-drawer');
      if (drawer && drawer.classList.contains('open')) {
        this.closeDrawer();
      }
    });

    // Shared gesture router inside #prose-content
    this._addManagedListener(this.container, 'mousedown', (rawEvent) => {
      const mouseEvent = rawEvent as MouseEvent;
      this.handledDoubleClickOnMouseUp = false;
      this.suppressNextMarkClick = false;
      const button = mouseEvent.button ?? 0;
      if (button !== 0) {
        this.ignoreCurrentPointerGesture = true;
        this.hasActivePointerDown = false;
        return;
      }
      this.ignoreCurrentPointerGesture = false;
      this.hasActivePointerDown = true;
      this.pointerDownButton = button;
      this.pointerDownX = mouseEvent.clientX ?? 0;
      this.pointerDownY = mouseEvent.clientY ?? 0;
      this.pointerMoved = false;
    });

    this._addManagedListener(this.container, 'mousemove', (rawEvent) => {
      if (!this.hasActivePointerDown || this.pointerMoved) return;
      const mouseEvent = rawEvent as MouseEvent;
      const deltaX = (mouseEvent.clientX ?? 0) - this.pointerDownX;
      const deltaY = (mouseEvent.clientY ?? 0) - this.pointerDownY;
      if (Math.hypot(deltaX, deltaY) > 4) {
        this.pointerMoved = true;
      }
    });

    const handlePointerSelectionEnd = (rawEvent?: Event) => {
      const mouseEvent = rawEvent as MouseEvent | undefined;
      const wasActiveDown = this.hasActivePointerDown;
      const pointerButton = mouseEvent?.button ?? this.pointerDownButton;
      if (this.ignoreCurrentPointerGesture || pointerButton !== 0) {
        this.hasActivePointerDown = false;
        this.ignoreCurrentPointerGesture = false;
        return;
      }

      if (wasActiveDown && mouseEvent && typeof mouseEvent.clientX === 'number') {
        const deltaX = mouseEvent.clientX - this.pointerDownX;
        const deltaY = mouseEvent.clientY - this.pointerDownY;
        if (Math.hypot(deltaX, deltaY) > 4) {
          this.pointerMoved = true;
        }
      }
      const didDrag = this.pointerMoved;
      const clickDetail = mouseEvent?.detail ?? 0;
      this.hasActivePointerDown = false;

      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) {
        return;
      }

      const range = selection.getRangeAt(0);
      if (!this.container.contains(range.commonAncestorContainer)) {
        return;
      }

      const rawText = range.toString();
      if (!rawText || !rawText.trim()) {
        return;
      }

      if (clickDetail >= 3 || didDrag) {
        this._armMarkClickSuppression();
        this._openHighlightToolbarForSelection(selection, range);
        return;
      }

      if (clickDetail === 2 && !didDrag) {
        const openedDictionary = this.openDictionaryForSelection(selection, range);
        if (openedDictionary) {
          this.handledDoubleClickOnMouseUp = true;
          this._armMarkClickSuppression();
          return;
        }
      }

      // Preserve non-double-click highlight selections (or multi-word selections without click detail)
      if (!this.activeAnnotationId) {
        this._armMarkClickSuppression();
        this._openHighlightToolbarForSelection(selection, range);
      }
    };

    this._addManagedListener(this.container, 'mouseup', handlePointerSelectionEnd);
    this._addManagedListener(this.container, 'touchend', (rawEvent) => {
      handlePointerSelectionEnd(rawEvent);
    });

    this._addManagedListener(this.container, 'dblclick', (rawEvent) => {
      const mouseEvent = rawEvent as MouseEvent;
      if ((mouseEvent.button ?? 0) !== 0 || this.ignoreCurrentPointerGesture) {
        return;
      }
      if (this.handledDoubleClickOnMouseUp) {
        this.handledDoubleClickOnMouseUp = false;
        return;
      }
      if (this.pointerMoved || (mouseEvent.detail ?? 0) >= 3) {
        return;
      }

      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (!this.container.contains(range.commonAncestorContainer)) {
        return;
      }
      if (this.openDictionaryForSelection(selection, range)) {
        this._armMarkClickSuppression();
      }
    });

    this._addManagedListener(document, 'selectionchange', () => {
      const selection = window.getSelection();
      const activeEl = document.activeElement;
      if (dictionaryPopover && (activeEl === dictionaryPopover || dictionaryPopover.contains(activeEl))) {
        return;
      }
      if ((!selection || selection.isCollapsed) && !this.activeAnnotationId) {
        if (
          toolbar &&
          noteInput &&
          activeEl !== noteInput &&
          !toolbar.contains(activeEl)
        ) {
          this.hideToolbar();
        }
      }
    });

    this._addManagedListener(this.container, 'click', (rawEvent) => {
      const mouseEvent = rawEvent as MouseEvent;
      if ((mouseEvent.button ?? 0) !== 0) return;

      if (this.suppressNextMarkClick) {
        this.suppressNextMarkClick = false;
        return;
      }

      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) {
        return;
      }

      const target = mouseEvent.target as HTMLElement | null;
      if (!target) return;

      // Preserve native navigation when a saved word sits inside a hyperlink
      const enclosingLink = target.closest?.('a[href]') as HTMLElement | null;
      if (enclosingLink && this.container.contains(enclosingLink)) {
        if (this._isDictionaryOpen()) {
          this._dismissDictionaryPopover(false);
        }
        return;
      }

      const vocabMark = target.closest?.('mark.vocabulary-word') as HTMLElement | null;
      if (vocabMark) {
        const vocabId = vocabMark.getAttribute('data-vocab-id');
        if (vocabId && this.openSavedVocabularyPopover(vocabId, vocabMark)) {
          return;
        }
      }

      const annotationMark = target.closest?.('mark.annotation-highlight') as HTMLElement | null;
      if (annotationMark) {
        const id = annotationMark.getAttribute('data-annotation-id');
        if (id) {
          this._dismissDictionaryPopover(false);
          this.activeAnnotationId = id;
          this.pendingSelection = null;
          const targetAnnotation = this.annotations.find((a) => a.id === id);
          if (targetAnnotation) {
            const rect = annotationMark.getBoundingClientRect();
            this.positionToolbar(rect);

            if (deleteButton) deleteButton.style.display = 'inline-flex';
            toolbar?.querySelectorAll('.annotation-color-btn').forEach((colorButton) => {
              if (colorButton.getAttribute('data-color') === targetAnnotation.color) {
                colorButton.classList.add('active');
              } else {
                colorButton.classList.remove('active');
              }
            });

            if (targetAnnotation.note && noteContainer && noteInput) {
              noteContainer.style.display = 'flex';
              noteInput.value = targetAnnotation.note;
            } else if (noteContainer) {
              noteContainer.style.display = 'none';
            }
          }
          return;
        }
      }

      if (this._isDictionaryOpen()) {
        this._dismissDictionaryPopover(false);
      }
    });

    this._addManagedListener(this.container, 'keydown', (rawEvent) => {
      const keyEvent = rawEvent as KeyboardEvent;
      const target = keyEvent.target as HTMLElement | null;
      if (!target) return;
      const vocabMark = target.closest?.('mark.vocabulary-word') as HTMLElement | null;
      if (!vocabMark || vocabMark.closest?.('a[href]')) return;

      if (keyEvent.key === 'Enter') {
        keyEvent.preventDefault();
        const vocabId = vocabMark.getAttribute('data-vocab-id');
        if (vocabId) {
          this.openSavedVocabularyPopover(vocabId, vocabMark);
        }
      } else if (keyEvent.key === ' ') {
        keyEvent.preventDefault();
      }
    });

    this._addManagedListener(this.container, 'keyup', (rawEvent) => {
      const keyEvent = rawEvent as KeyboardEvent;
      if (keyEvent.key !== ' ') return;
      const target = keyEvent.target as HTMLElement | null;
      if (!target) return;
      const vocabMark = target.closest?.('mark.vocabulary-word') as HTMLElement | null;
      if (!vocabMark || vocabMark.closest?.('a[href]')) return;

      const vocabId = vocabMark.getAttribute('data-vocab-id');
      if (vocabId) {
        this.openSavedVocabularyPopover(vocabId, vocabMark);
      }
    });

    toolbar?.querySelectorAll('.annotation-color-btn').forEach((colorButton) => {
      this._addManagedListener(colorButton, 'click', () => {
        const color = colorButton.getAttribute('data-color') as AnnotationColor;
        if (!color || !ANNOTATION_COLORS[color]) return;

        if (this.activeAnnotationId) {
          void this.updateAnnotation(this.activeAnnotationId, { color });
        } else {
          const note = noteInput?.value;
          void this.addAnnotation(color, note);
        }
      });
    });

    if (addNoteButton && noteContainer && noteInput) {
      this._addManagedListener(addNoteButton, 'click', () => {
        noteContainer.style.display = 'flex';
        noteInput.focus();
      });
    }

    if (cancelNoteButton && noteContainer) {
      this._addManagedListener(cancelNoteButton, 'click', () => {
        noteContainer.style.display = 'none';
      });
    }

    if (saveNoteButton && noteInput) {
      this._addManagedListener(saveNoteButton, 'click', () => {
        const note = noteInput.value;
        if (this.activeAnnotationId) {
          void this.updateAnnotation(this.activeAnnotationId, { note });
        } else if (this.pendingSelection) {
          void this.addAnnotation('yellow', note);
        }
      });
    }

    if (deleteButton) {
      this._addManagedListener(deleteButton, 'click', () => {
        if (this.activeAnnotationId) {
          void this.deleteAnnotation(this.activeAnnotationId);
        }
      });
    }

    this._addManagedListener(document, 'mousedown', (rawEvent) => {
      const mouseEvent = rawEvent as MouseEvent;
      const target = mouseEvent.target as HTMLElement | null;
      if (!target) return;

      if (
        this._isDictionaryOpen() &&
        dictionaryPopover &&
        !dictionaryPopover.contains(target) &&
        !target.closest?.('mark.vocabulary-word') &&
        !this.container.contains(target)
      ) {
        this._dismissDictionaryPopover(false);
      }

      if (toolbar && toolbar.classList.contains('visible')) {
        if (
          !toolbar.contains(target) &&
          !target.closest?.('mark.annotation-highlight') &&
          !this.container.contains(target)
        ) {
          this.hideToolbar();
        }
      }
    });

    this._addManagedListener(window, 'resize', () => {
      if (this._isDictionaryOpen()) {
        this._positionDictionaryPopover();
      }
      const drawer = document.getElementById('annotations-drawer');
      const backdrop = document.getElementById('annotations-backdrop');
      if (drawer && backdrop && drawer.classList.contains('open')) {
        this._syncDrawerModalState(drawer, backdrop);
      }
    });

    this._addManagedListener(window, 'scroll', () => {
      if (this._isDictionaryOpen()) {
        this._positionDictionaryPopover();
      }
    });
  }
}

/**
 * Initializes inline highlighting and annotation UI for the given post slug.
 */
export function initAnnotations(slug: string): AnnotationManager | null {
  const prose = document.getElementById('prose-content');
  if (!prose || !slug) return null;

  if (activeAnnotationManagerInstance) {
    activeAnnotationManagerInstance.destroy();
  }
  const manager = new AnnotationManager(slug, prose);
  activeAnnotationManagerInstance = manager;
  void manager.init();
  return manager;
}

/**
 * Automatically discovers the active post slug from #annotations-drawer and mounts the annotation controller.
 */
export function mountAnnotations(): AnnotationManager | null {
  if (typeof document === 'undefined') return null;
  const drawer = document.getElementById('annotations-drawer');
  const slug = drawer?.getAttribute('data-slug');
  if (!slug) return null;
  return initAnnotations(slug);
}
