import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateAnnotationId,
  getAllLocalAnnotations,
  getLocalAnnotations,
  saveLocalAnnotations,
  fetchServerAnnotations,
  saveServerAnnotation,
  deleteServerAnnotation,
  mergeAnnotations,
  findTextMatch,
  buildTextMap,
  wrapTextRange,
  wrapVocabularyRange,
  clearAnnotations,
  renderAnnotations,
  removeAnnotationMark,
  formatAnnotationsAsMarkdown,
  mountAnnotations,
  extractSelectionQuote,
  AnnotationManager,
  createAnnotationApiAdapter,
  findVocabularyMatch,
  clearVocabularyMarks,
  removeVocabularyMark,
  renderVocabularyMarks,
  renderProseMarks,
  type Annotation,
  type PersistenceStatus,
  type TextNodeMapping,
  STORAGE_KEY,
  PENDING_STORAGE_KEY,
} from '../annotations';
import { ANNOTATION_LIMITS } from '../../utils/annotation-limits';
import { VOCABULARY_PENDING_STORAGE_KEY, type VocabularyItem } from '../dictionary';

// ============================================================================
// Lightweight DOM Mock for Node / Vitest
// ============================================================================

class MockNode {
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;

  nodeType: number;
  nodeValue: string | null = null;
  parentNode: MockElement | null = null;
  parentElement: MockElement | null = null;

  constructor(nodeType: number, nodeValue: string | null = null) {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
  }

  contains(node: MockNode | null): boolean {
    let currentNode: MockNode | null = node;
    while (currentNode) {
      if (currentNode === this) return true;
      currentNode = currentNode.parentNode;
    }
    return false;
  }
}

class MockText extends MockNode {
  constructor(text: string) {
    super(MockNode.TEXT_NODE, text);
  }

  get length(): number {
    return this.nodeValue ? this.nodeValue.length : 0;
  }

  splitText(offset: number): MockText {
    const fullText = this.nodeValue || '';
    const before = fullText.slice(0, offset);
    const after = fullText.slice(offset);
    this.nodeValue = before;

    const nextText = new MockText(after);
    nextText.parentNode = this.parentNode;
    nextText.parentElement = this.parentElement;

    if (this.parentNode) {
      const nodeIndex = this.parentNode.childNodes.indexOf(this);
      if (nodeIndex !== -1) {
        this.parentNode.childNodes.splice(nodeIndex + 1, 0, nextText);
      }
    }
    return nextText;
  }

  replaceWith(newElement: MockElement) {
    if (this.parentNode) {
      const nodeIndex = this.parentNode.childNodes.indexOf(this);
      if (nodeIndex !== -1) {
        this.parentNode.childNodes.splice(nodeIndex, 1, newElement);
        newElement.parentNode = this.parentNode;
        newElement.parentElement = this.parentNode;
        this.parentNode = null;
        this.parentElement = null;
      }
    }
  }
}

class MockElement extends MockNode {
  tagName: string;
  private _className = '';
  get className(): string {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList.classes.clear();
    val
      .split(/\s+/)
      .filter(Boolean)
      .forEach((className) => this.classList.classes.add(className));
  }

  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  childNodes: MockNode[] = [];
  innerHTML = '';
  textContent = '';
  classList = {
    classes: new Set<string>(),
    add: (className: string) => this.classList.classes.add(className),
    remove: (className: string) => this.classList.classes.delete(className),
    contains: (className: string) => this.classList.classes.has(className),
    toggle: (className: string, force?: boolean) => {
      const shouldHave = force !== undefined ? force : !this.classList.classes.has(className);
      if (shouldHave) {
        this.classList.classes.add(className);
      } else {
        this.classList.classes.delete(className);
      }
      return shouldHave;
    },
  };
  style: Record<string, string> = {};
  listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  focusCount = 0;

  focus() {
    this.focusCount += 1;
    if ((global as any).document) {
      (global as any).document.activeElement = this;
    }
  }

  addEventListener(event: string, fn: (...args: unknown[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event)!.push(fn);
  }

  removeEventListener(event: string, fn: (...args: unknown[]) => void) {
    const list = this.listeners.get(event);
    if (list) {
      const listenerIndex = list.indexOf(fn);
      if (listenerIndex !== -1) list.splice(listenerIndex, 1);
    }
  }

  constructor(tagName = 'div') {
    super(MockNode.ELEMENT_NODE, null);
    this.tagName = tagName.toUpperCase();
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getBoundingClientRect() {
    return { top: 40, left: 60, bottom: 60, right: 140, width: 80, height: 20 };
  }

  dispatchEvent(eventType: string, payload: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(eventType) ?? []) {
      listener(payload);
    }
  }

  closest(selector: string): MockElement | null {
    if (this.matchesSelector(selector)) {
      return this;
    }
    let cursor = this.parentElement;
    while (cursor) {
      if (cursor.matchesSelector(selector)) {
        return cursor;
      }
      cursor = cursor.parentElement;
    }
    return null;
  }

  matchesSelector(selector: string): boolean {
    if (selector === 'mark.annotation-highlight') {
      return this.tagName === 'MARK' && this.classList.contains('annotation-highlight');
    }
    if (selector === 'mark.vocabulary-word') {
      return this.tagName === 'MARK' && this.classList.contains('vocabulary-word');
    }
    if (selector === '.vocabulary-circle-svg') {
      return this.classList.contains('vocabulary-circle-svg');
    }
    if (selector === '.annotation-card') {
      return this.classList.contains('annotation-card');
    }
    if (selector === '.vocabulary-card') {
      return this.classList.contains('vocabulary-card');
    }
    if (selector === 'a[href]') {
      return this.tagName === 'A' && this.hasAttribute('href');
    }
    if (selector.startsWith('[data-action=')) {
      const actionValue = selector.match(/data-action="([^"]+)"/)?.[1];
      const vocabIdValue = selector.match(/data-vocab-id="([^"]+)"/)?.[1];
      if (vocabIdValue !== undefined) {
        return (
          this.getAttribute('data-action') === actionValue &&
          this.getAttribute('data-vocab-id') === vocabIdValue
        );
      }
      return this.getAttribute('data-action') === actionValue;
    }
    return false;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === 'class') {
      this.className = value;
    }
    if (name.startsWith('data-')) {
      const prop = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[prop] = value;
    }
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name.startsWith('data-')) {
      const prop = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      delete this.dataset[prop];
    }
  }

  appendChild<T extends MockNode>(child: T): T {
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  replaceWith(...newNodes: MockNode[]) {
    if (this.parentNode) {
      const nodeIndex = this.parentNode.childNodes.indexOf(this);
      if (nodeIndex !== -1) {
        this.parentNode.childNodes.splice(nodeIndex, 1, ...newNodes);
        newNodes.forEach((newNode) => {
          newNode.parentNode = this.parentNode;
          newNode.parentElement = this.parentNode;
        });
        this.parentNode = null;
        this.parentElement = null;
      }
    }
  }

  normalize() {
    for (let i = 0; i < this.childNodes.length; i++) {
      const child = this.childNodes[i];
      if (child.nodeType === MockNode.TEXT_NODE) {
        while (
          i + 1 < this.childNodes.length &&
          this.childNodes[i + 1].nodeType === MockNode.TEXT_NODE
        ) {
          const nextTextNode = this.childNodes[i + 1] as MockText;
          child.nodeValue = (child.nodeValue || '') + (nextTextNode.nodeValue || '');
          this.childNodes.splice(i + 1, 1);
        }
      } else if (child.nodeType === MockNode.ELEMENT_NODE) {
        (child as MockElement).normalize();
      }
    }
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];

    const walk = (currentElement: MockElement) => {
      for (const child of currentElement.childNodes) {
        if (child.nodeType === MockNode.ELEMENT_NODE) {
          const elem = child as MockElement;
          if (elem.matchesSelector(selector)) {
            results.push(elem);
          } else if (selector.startsWith('mark.annotation-highlight[data-annotation-id=')) {
            const id = selector.match(/data-annotation-id="([^"]+)"/)?.[1];
            if (
              elem.tagName === 'MARK' &&
              elem.classList.contains('annotation-highlight') &&
              elem.getAttribute('data-annotation-id') === id
            ) {
              results.push(elem);
            }
          } else if (selector.startsWith('mark.vocabulary-word[data-vocab-id=')) {
            const id = selector.match(/data-vocab-id="([^"]+)"/)?.[1];
            if (
              elem.tagName === 'MARK' &&
              elem.classList.contains('vocabulary-word') &&
              elem.getAttribute('data-vocab-id') === id
            ) {
              results.push(elem);
            }
          }
          walk(elem);
        }
      }
    };

    walk(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    const list = this.querySelectorAll(selector);
    return list.length > 0 ? list[0] : null;
  }
}

class MockTreeWalker {
  root: MockNode;
  filter: { acceptNode(node: MockNode): number };
  nodes: MockNode[] = [];
  currentIndex = -1;

  constructor(root: MockNode, filter: { acceptNode(node: MockNode): number }) {
    this.root = root;
    this.filter = filter;
    this.buildList(root);
  }

  private buildList(currentNode: MockNode) {
    if (currentNode !== this.root) {
      if (currentNode.nodeType === MockNode.TEXT_NODE) {
        const filterResult = this.filter.acceptNode(currentNode);
        if (filterResult === 1) {
          this.nodes.push(currentNode);
        }
      }
    }
    if (currentNode.nodeType === MockNode.ELEMENT_NODE) {
      const currentElement = currentNode as MockElement;
      for (const child of currentElement.childNodes) {
        this.buildList(child);
      }
    }
  }

  nextNode(): MockNode | null {
    this.currentIndex++;
    if (this.currentIndex < this.nodes.length) {
      return this.nodes[this.currentIndex];
    }
    return null;
  }
}

// ============================================================================
// Global Setup
// ============================================================================

const mockStorage = new Map<string, string>();

function setupTestEnvironment() {
  mockStorage.clear();

  (global as any).Node = MockNode;
  (global as any).Text = MockText;
  (global as any).HTMLElement = MockElement;
  (global as any).NodeFilter = {
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };

  (global as any).document = {
    createElement(tag: string) {
      return new MockElement(tag);
    },
    createTreeWalker(root: MockNode, _whatToShow: number, filter: any) {
      return new MockTreeWalker(root, filter);
    },
    getElementById: vi.fn(),
    querySelector: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  (global as any).window = {
    navigator: {
      locks: { request: (_name: string, task: () => Promise<void>) => task() },
    },
    localStorage: {
      getItem: vi.fn((key: string) => mockStorage.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        mockStorage.set(key, value);
      }),
      removeItem: vi.fn((key: string) => {
        mockStorage.delete(key);
      }),
    },
    getSelection: vi.fn(),
    scrollY: 0,
    scrollX: 0,
    innerWidth: 1024,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  (global as any).fetch = vi.fn();
}

function teardownTestEnvironment() {
  delete (global as any).Node;
  delete (global as any).Text;
  delete (global as any).HTMLElement;
  delete (global as any).NodeFilter;
  delete (global as any).document;
  delete (global as any).window;
  delete (global as any).fetch;
}

// ============================================================================
// Test Suites
// ============================================================================

describe('annotations module', () => {
  beforeEach(() => {
    setupTestEnvironment();
  });

  afterEach(() => {
    teardownTestEnvironment();
    vi.restoreAllMocks();
  });

  // --------------------------------------------------------------------------
  // 1. ID Generation
  // --------------------------------------------------------------------------
  describe('generateAnnotationId', () => {
    it('generates a string starting with ann_ and has unique random suffixes', () => {
      const id1 = generateAnnotationId();
      const id2 = generateAnnotationId();
      expect(id1.startsWith('ann_')).toBe(true);
      expect(id2.startsWith('ann_')).toBe(true);
      expect(id1).not.toBe(id2);
    });
  });

  // --------------------------------------------------------------------------
  // 2. LocalStorage Caching
  // --------------------------------------------------------------------------
  describe('localStorage caching', () => {
    const slug = 'test-author/posts/example';

    it('returns empty record when storage is empty', () => {
      expect(getAllLocalAnnotations()).toEqual({});
      expect(getLocalAnnotations(slug)).toEqual([]);
    });

    it('writes and retrieves annotations for a slug', () => {
      const sample: Annotation[] = [
        {
          id: 'ann_1',
          text: 'hello world',
          prefix: '',
          suffix: '',
          color: 'yellow',
          createdAt: '2026-09-27T12:00:00Z',
          updatedAt: '2026-09-27T12:00:00Z',
        },
      ];

      saveLocalAnnotations(slug, sample);
      expect(getLocalAnnotations(slug)).toEqual(sample);

      const allAnnotations = getAllLocalAnnotations();
      expect(allAnnotations[slug]).toEqual(sample);
    });

    it('removes slug key when empty annotations array is saved', () => {
      saveLocalAnnotations(slug, [
        {
          id: 'ann_1',
          text: 'temp',
          prefix: '',
          suffix: '',
          color: 'blue',
          createdAt: '',
          updatedAt: '',
        },
      ]);
      expect(getLocalAnnotations(slug).length).toBe(1);

      saveLocalAnnotations(slug, []);
      expect(getLocalAnnotations(slug)).toEqual([]);
      expect(getAllLocalAnnotations()[slug]).toBeUndefined();
    });

    it('handles corrupted JSON in localStorage gracefully without throwing', () => {
      mockStorage.set(STORAGE_KEY, '{invalid_json}');
      expect(getAllLocalAnnotations()).toEqual({});
      expect(getLocalAnnotations(slug)).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // 3. Dev Server API Integration
  // --------------------------------------------------------------------------
  describe('server API integration', () => {
    const slug = 'author/posts/slug-1';

    it('fetchServerAnnotations returns parsed annotations on success', async () => {
      const serverList = [{ id: 'ann_srv', text: 'abc', color: 'green' }];
      (global as any).fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => serverList,
      });

      const serverAnnotations = await fetchServerAnnotations(slug);
      expect(serverAnnotations).toEqual(serverList);
      expect((global as any).fetch).toHaveBeenCalledWith(
        `/api/annotations?slug=${encodeURIComponent(slug)}`
      );
    });

    it('fetchServerAnnotations returns null on network failure', async () => {
      (global as any).fetch.mockRejectedValueOnce(new Error('Network error'));
      const serverAnnotations = await fetchServerAnnotations(slug);
      expect(serverAnnotations).toBeNull();
    });

    it('saveServerAnnotation posts annotation payload', async () => {
      (global as any).fetch.mockResolvedValueOnce({ ok: true });
      const annotation: Annotation = {
        id: 'ann_save',
        text: 'saved text',
        prefix: 'pre',
        suffix: 'suf',
        color: 'pink',
        createdAt: '2026-09-27T10:00:00Z',
        updatedAt: '2026-09-27T10:00:00Z',
      };

      const success = await saveServerAnnotation(slug, annotation);
      expect(success).toBe(true);
      expect((global as any).fetch).toHaveBeenCalledWith('/api/annotations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, annotation }),
      });
    });

    it('deleteServerAnnotation sends DELETE request with slug and id query params', async () => {
      (global as any).fetch.mockResolvedValueOnce({ ok: true });
      const success = await deleteServerAnnotation(slug, 'ann_del');
      expect(success).toBe(true);
      expect((global as any).fetch).toHaveBeenCalledWith(
        `/api/annotations?slug=${encodeURIComponent(slug)}&id=ann_del`,
        { method: 'DELETE' }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 4. State Merging
  // --------------------------------------------------------------------------
  describe('mergeAnnotations', () => {
    it('merges distinct items from local and server', () => {
      const local: Annotation[] = [
        {
          id: 'ann_local',
          text: 'local note',
          prefix: '',
          suffix: '',
          color: 'yellow',
          createdAt: '2026-09-27T10:00:00Z',
          updatedAt: '2026-09-27T10:00:00Z',
        },
      ];
      const server: Annotation[] = [
        {
          id: 'ann_server',
          text: 'server note',
          prefix: '',
          suffix: '',
          color: 'purple',
          createdAt: '2026-09-27T11:00:00Z',
          updatedAt: '2026-09-27T11:00:00Z',
        },
      ];

      const mergedAnnotations = mergeAnnotations(local, server);
      expect(mergedAnnotations).toHaveLength(2);
      expect(mergedAnnotations.map((annotation) => annotation.id)).toContain('ann_local');
      expect(mergedAnnotations.map((annotation) => annotation.id)).toContain('ann_server');
    });

    it('resolves conflicts in favor of latest updatedAt', () => {
      const localOlder: Annotation = {
        id: 'ann_same',
        text: 'old text',
        prefix: '',
        suffix: '',
        color: 'yellow',
        createdAt: '2026-09-27T10:00:00Z',
        updatedAt: '2026-09-27T10:00:00Z',
      };
      const serverNewer: Annotation = {
        id: 'ann_same',
        text: 'new server text',
        prefix: '',
        suffix: '',
        color: 'green',
        createdAt: '2026-09-27T10:00:00Z',
        updatedAt: '2026-09-27T12:00:00Z',
      };

      const mergedAnnotations1 = mergeAnnotations([localOlder], [serverNewer]);
      expect(mergedAnnotations1[0].text).toBe('new server text');
      expect(mergedAnnotations1[0].color).toBe('green');

      const localNewer: Annotation = {
        ...localOlder,
        text: 'new local text',
        updatedAt: '2026-09-27T14:00:00Z',
      };
      const mergedAnnotations2 = mergeAnnotations([localNewer], [serverNewer]);
      expect(mergedAnnotations2[0].text).toBe('new local text');
    });
  });

  // --------------------------------------------------------------------------
  // 5. TextQuoteSelector Matching Algorithm
  // --------------------------------------------------------------------------
  describe('findTextMatch', () => {
    const documentText =
      'The quick brown fox jumps over the lazy dog. Fox jumps are majestic and fast. Another fox.';

    it('returns exact context match when prefix and suffix match', () => {
      const match = findTextMatch(documentText, 'brown fox', 'The quick ', ' jumps over');
      expect(match).not.toBeNull();
      expect(match?.start).toBe(10);
      expect(match?.end).toBe(19);
      expect(documentText.slice(match!.start, match!.end)).toBe('brown fox');
    });

    it('disambiguates identical repeated phrases using context prefix and suffix', () => {
      const text = 'fox';
      const matchFirst = findTextMatch(documentText, text, 'The quick brown ', ' jumps over');
      expect(matchFirst).not.toBeNull();
      expect(matchFirst?.start).toBe(16);

      const matchLast = findTextMatch(documentText, text, 'Another ', '.');
      expect(matchLast).not.toBeNull();
      expect(matchLast?.start).toBe(86);
    });

    it('falls back to single occurrence match if context is missing', () => {
      const match = findTextMatch(documentText, 'majestic', '', '');
      expect(match).not.toBeNull();
      expect(documentText.slice(match!.start, match!.end)).toBe('majestic');
    });

    it('returns null if text does not exist in fullText', () => {
      const match = findTextMatch(documentText, 'nonexistent phrase', '', '');
      expect(match).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // 6. DOM Tree Mapping & Text Extraction
  // --------------------------------------------------------------------------
  describe('buildTextMap', () => {
    it('concatenates text nodes across paragraphs and ignores excluded tags', () => {
      const container = new MockElement('div');
      const paragraphElement = new MockElement('p');
      paragraphElement.appendChild(new MockText('First paragraph. '));

      const script = new MockElement('script');
      script.appendChild(new MockText('console.log("ignore me");'));

      const heading = new MockElement('h2');
      const anchor = new MockElement('a');
      anchor.setAttribute('class', 'heading-anchor');
      anchor.appendChild(new MockText('#'));
      heading.appendChild(anchor);
      heading.appendChild(new MockText('Heading title'));

      container.appendChild(paragraphElement);
      container.appendChild(script);
      container.appendChild(heading);

      const { fullText, textNodes } = buildTextMap(container as any);
      expect(fullText).toBe('First paragraph. Heading title');
      expect(textNodes.length).toBe(2);
      expect(textNodes[0].start).toBe(0);
      expect(textNodes[0].end).toBe(17);
      expect(textNodes[1].start).toBe(17);
      expect(textNodes[1].end).toBe(30);
    });
  });

  // --------------------------------------------------------------------------
  // 7. Selection Serialization
  // --------------------------------------------------------------------------
  describe('extractSelectionQuote', () => {
    it('extracts text and 32-char prefix/suffix within container', () => {
      const container = new MockElement('div');
      const textNode = new MockText(
        'Before context padding 1234567890 Target highlight phrase After context padding 1234567890'
      );
      container.appendChild(textNode);

      const mockRange = {
        commonAncestorContainer: container,
        startContainer: textNode,
        startOffset: 34,
        endContainer: textNode,
        endOffset: 57,
        toString: () => 'Target highlight phrase',
      };

      const mockSelection = {
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => mockRange,
      };

      const quote = extractSelectionQuote(mockSelection as any, container as any);
      expect(quote).not.toBeNull();
      expect(quote?.text).toBe('Target highlight phrase');
      expect(quote?.prefix.length).toBeLessThanOrEqual(32);
      expect(quote?.suffix.length).toBeLessThanOrEqual(32);
    });

    it('returns null for collapsed or empty selections', () => {
      const container = new MockElement('div');
      const mockSelection = {
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({ commonAncestorContainer: container, toString: () => '' }),
      };
      expect(extractSelectionQuote(mockSelection as any, container as any)).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // 8. DOM Wrapping & Unwrapping
  // --------------------------------------------------------------------------
  describe('wrapTextRange and clearAnnotations', () => {
    it('wraps matched text range into mark.annotation-highlight', () => {
      const container = new MockElement('div');
      const textNode = new MockText('The quick brown fox jumps');
      container.appendChild(textNode);

      const textNodes: TextNodeMapping[] = [{ node: textNode as any, start: 0, end: 25 }];

      const annotation: Annotation = {
        id: 'ann_test_wrap',
        text: 'brown fox',
        prefix: 'The quick ',
        suffix: ' jumps',
        color: 'yellow',
        note: 'My test note',
        createdAt: '2026-09-27T12:00:00Z',
        updatedAt: '2026-09-27T12:00:00Z',
      };

      const marks = wrapTextRange(textNodes, 10, 19, annotation);
      expect(marks.length).toBe(1);
      expect(marks[0].tagName).toBe('MARK');
      expect(marks[0].getAttribute('data-annotation-id')).toBe('ann_test_wrap');
      expect(marks[0].getAttribute('data-color')).toBe('yellow');
      expect(marks[0].getAttribute('data-has-note')).toBe('true');
      expect(marks[0].getAttribute('title')).toBe('My test note');

      // Unwrapping
      clearAnnotations(container as any);
      const remainingMarks = container.querySelectorAll('mark.annotation-highlight');
      expect(remainingMarks.length).toBe(0);
      expect(container.childNodes.length).toBe(1);
      expect(container.childNodes[0].nodeValue).toBe('The quick brown fox jumps');
    });

    it('removeAnnotationMark removes only marks with matching ID', () => {
      const container = new MockElement('div');
      const textNode = new MockText('Item A Item B');
      container.appendChild(textNode);

      const annotationA: Annotation = {
        id: 'ann_a',
        text: 'Item A',
        prefix: '',
        suffix: '',
        color: 'yellow',
        createdAt: '',
        updatedAt: '',
      };
      const annotationB: Annotation = {
        id: 'ann_b',
        text: 'Item B',
        prefix: '',
        suffix: '',
        color: 'pink',
        createdAt: '',
        updatedAt: '',
      };

      renderAnnotations(container as any, [annotationA, annotationB]);
      expect(container.querySelectorAll('mark.annotation-highlight').length).toBe(2);

      removeAnnotationMark(container as any, 'ann_a');
      const marks = container.querySelectorAll('mark.annotation-highlight');
      expect(marks.length).toBe(1);
      expect(marks[0].getAttribute('data-annotation-id')).toBe('ann_b');
    });
  });

  // --------------------------------------------------------------------------
  // 9. Markdown Export Formatting
  // --------------------------------------------------------------------------
  describe('formatAnnotationsAsMarkdown', () => {
    it('formats highlights and notes into standard Markdown quotes', () => {
      const annotations: Annotation[] = [
        {
          id: 'ann_1',
          text: 'First highlight.\nMulti-line passage.',
          prefix: '',
          suffix: '',
          color: 'yellow',
          note: 'Key insight for architecture',
          createdAt: '2026-09-27T12:00:00Z',
          updatedAt: '2026-09-27T12:00:00Z',
        },
      ];

      const markdownContent = formatAnnotationsAsMarkdown('Architecture Deep Dive', annotations);
      expect(markdownContent).toContain('# Notes & Highlights: Architecture Deep Dive');
      expect(markdownContent).toContain('> First highlight.');
      expect(markdownContent).toContain('> Multi-line passage.');
      expect(markdownContent).toContain('**Note:** Key insight for architecture');
      expect(markdownContent).toContain('Highlighted on');
    });
  });

  // --------------------------------------------------------------------------
  // 10. AnnotationManager Controller Lifecycle
  // --------------------------------------------------------------------------
  describe('AnnotationManager', () => {
    it.each(['text', 'note'] as const)(
      'rejects oversized %s before storing or sending a create',
      async (oversizedField) => {
        const selectionText =
          oversizedField === 'text' ? 'x'.repeat(ANNOTATION_LIMITS.text + 1) : 'selected text';
        const container = new MockElement('div');
        const textNode = new MockText(selectionText);
        container.appendChild(textNode);
        const removeAllRanges = vi.fn();
        (global as any).window.getSelection = () => ({
          rangeCount: 1,
          isCollapsed: false,
          removeAllRanges,
          getRangeAt: () => ({
            commonAncestorContainer: container,
            startContainer: textNode,
            startOffset: 0,
            endContainer: textNode,
            endOffset: selectionText.length,
            toString: () => selectionText,
          }),
        });
        const manager = new AnnotationManager('author/oversized-input', container as any);
        const result = await manager.addAnnotation(
          'yellow',
          oversizedField === 'note' ? 'x'.repeat(ANNOTATION_LIMITS.note + 1) : undefined
        );
        expect(result).toBeNull();
        expect(mockStorage.get(PENDING_STORAGE_KEY)).toBeUndefined();
        expect((global as any).fetch).not.toHaveBeenCalled();
        expect(removeAllRanges).not.toHaveBeenCalled();
        expect(manager.getPersistenceStatus().kind).toBe('sync-error');
        manager.destroy();
      }
    );

    it('rejects an oversized note edit while preserving the confirmed annotation', async () => {
      const annotation: Annotation = {
        id: 'existing',
        text: 'selected text',
        prefix: '',
        suffix: '',
        color: 'yellow',
        note: 'original note',
        createdAt: '2026-11-24T10:00:00Z',
        updatedAt: '2026-11-24T10:00:00Z',
      };
      const container = new MockElement('div');
      container.appendChild(new MockText(annotation.text));
      (global as any).fetch.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => [annotation],
        };
      });
      const manager = new AnnotationManager('author/oversized-edit', container as any);
      await manager.init();
      const postCallsBeforeReject = ((global as any).fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
        (args: unknown[]) => args[0] === '/api/annotations'
      ).length;
      expect(
        await manager.updateAnnotation(annotation.id, {
          note: 'x'.repeat(ANNOTATION_LIMITS.note + 1),
        })
      ).toBe(false);
      expect(manager.getAnnotations()[0].note).toBe('original note');
      expect(mockStorage.get(PENDING_STORAGE_KEY)).toBeUndefined();
      const postCallsAfterReject = ((global as any).fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
        (args: unknown[]) => args[0] === '/api/annotations'
      ).length;
      expect(postCallsAfterReject).toBe(postCallsBeforeReject);
      manager.destroy();
    });

    it('treats server GET as authoritative over stale cache and completes update/delete persistence flow', async () => {
      const container = new MockElement('div');
      container.appendChild(new MockText('Article content paragraph for test.'));

      const confirmedAnnotation: Annotation = {
        id: 'ann_mgr',
        text: 'Article content',
        prefix: '',
        suffix: '',
        color: 'blue',
        createdAt: '2026-09-27T10:00:00Z',
        updatedAt: '2026-09-27T10:00:00Z',
      };

      // Stale cached item absent from server snapshot must stay deleted
      saveLocalAnnotations('author/post-1', [
        {
          ...confirmedAnnotation,
          id: 'ann_stale_deleted',
        },
      ]);

      (global as any).fetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => [confirmedAnnotation],
      });

      const manager = new AnnotationManager('author/post-1', container as any);
      await manager.init();

      expect(manager.getAnnotations()).toHaveLength(1);
      expect(manager.getAnnotations()[0].id).toBe('ann_mgr');
      expect(getLocalAnnotations('author/post-1').map((a) => a.id)).toEqual(['ann_mgr']);

      // Update annotation
      (global as any).fetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          ok: true,
          annotation: {
            ...confirmedAnnotation,
            color: 'pink',
            note: 'Updated note',
            updatedAt: '2026-09-27T11:00:00Z',
          },
          annotations: [
            {
              ...confirmedAnnotation,
              color: 'pink',
              note: 'Updated note',
              updatedAt: '2026-09-27T11:00:00Z',
            },
          ],
        }),
      });

      await manager.updateAnnotation('ann_mgr', { color: 'pink', note: 'Updated note' });
      expect(manager.getAnnotations()[0].color).toBe('pink');
      expect(manager.getAnnotations()[0].note).toBe('Updated note');
      expect(manager.getPersistenceStatus().kind).toBe('confirmed');

      // Delete annotation
      (global as any).fetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, deleted: 'ann_mgr', existed: true, annotations: [] }),
      });

      await manager.deleteAnnotation('ann_mgr');
      expect(manager.getAnnotations()).toHaveLength(0);
      expect(getLocalAnnotations('author/post-1')).toEqual([]);
      expect(JSON.parse(mockStorage.get(PENDING_STORAGE_KEY) ?? '{}')).toEqual({});
      manager.destroy();
    });

    it('renders status bar states, supports manual Retry recovery, and preserves keyboard focus', async () => {
      const container = new MockElement('div');
      container.appendChild(new MockText('Highlightable sentence for persistence status tests.'));

      const statusBar = new MockElement('div');
      const statusMessage = new MockElement('span');
      const retryButton = new MockElement('button');
      const drawerCloseButton = new MockElement('button');
      const countBadge = new MockElement('span');

      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) => {
        if (id === 'annotations-sync-status') return statusBar;
        if (id === 'annotations-sync-message') return statusMessage;
        if (id === 'annotations-sync-retry') return retryButton;
        if (id === 'annotations-drawer-close') return drawerCloseButton;
        if (id === 'post-notes-count') return countBadge;
        return null;
      };

      try {
        // 1. Static / preview mode (404 HTML response) -> local-only status
        (global as any).fetch.mockResolvedValueOnce({
          ok: false,
          status: 404,
          headers: { get: () => 'text/html' },
        });

        const manager = new AnnotationManager('author/post-status', container as any);
        await manager.init();

        expect(manager.getPersistenceStatus().kind).toBe('local-only');
        expect(statusBar.getAttribute('data-status')).toBe('local-only');
        expect(statusBar.getAttribute('hidden')).toBeNull();
        expect(retryButton.getAttribute('hidden')).toBeNull();

        // 2. Make an edit while server is unavailable (503) -> sync-error
        (global as any).fetch.mockResolvedValueOnce({
          ok: false,
          status: 503,
          headers: { get: () => 'application/json' },
          json: async () => ({ error: 'Service unavailable' }),
        });

        // Simulate creating annotation directly via pending queue + selection mock
        (global as any).window.getSelection = () => ({
          rangeCount: 1,
          isCollapsed: false,
          getRangeAt: () => ({
            commonAncestorContainer: container,
            startContainer: container.childNodes[0],
            startOffset: 0,
            endContainer: container.childNodes[0],
            endOffset: 13,
            toString: () => 'Highlightable',
          }),
          removeAllRanges: vi.fn(),
        });

        const createdAnnotation = await manager.addAnnotation('yellow', 'Saved locally');
        expect(createdAnnotation).not.toBeNull();
        expect(manager.getPersistenceStatus().kind).toBe('sync-error');
        expect(statusBar.getAttribute('data-status')).toBe('sync-error');
        expect(countBadge.textContent).toBe('1 note');

        // Focus Retry button before triggering retry recovery
        retryButton.focus();
        expect((global as any).document.activeElement).toBe(retryButton);

        // 3. Server comes back; clicking Retry recovers to confirmed and moves focus safely
        (global as any).fetch
          .mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              ok: true,
              annotation: createdAnnotation,
              annotations: [createdAnnotation],
            }),
          })
          .mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [createdAnnotation],
          });

        for (const clickHandler of retryButton.listeners.get('click') ?? []) {
          clickHandler({});
        }
        await vi.waitFor(() => {
          expect(manager.getPersistenceStatus().kind).toBe('confirmed');
        });

        expect(statusBar.getAttribute('hidden')).toBe('');
        expect(retryButton.getAttribute('hidden')).toBe('');
        expect((global as any).document.activeElement).toBe(drawerCloseButton);

        // Export still formats visible annotations accurately
        const exportedMarkdown = formatAnnotationsAsMarkdown(
          'Status Post',
          manager.getAnnotations()
        );
        expect(exportedMarkdown).toContain('> Highlightable');
        expect(exportedMarkdown).toContain('**Note:** Saved locally');

        // 4. Storage write failure reports storage-error instead of pretending to save
        (global as any).window.localStorage.setItem = vi.fn(() => {
          throw new Error('QuotaExceededError');
        });
        const updateWhileStorageBlocked = await manager.updateAnnotation(createdAnnotation!.id, {
          color: 'green',
        });
        expect(updateWhileStorageBlocked).toBe(false);
        expect(manager.getPersistenceStatus().kind).toBe('storage-error');
        expect(statusBar.getAttribute('data-status')).toBe('storage-error');

        manager.destroy();
      } finally {
        (global as any).document.getElementById = originalGetElementById;
      }
    });

    it('drops obsolete updates silently when target annotation was deleted on server', async () => {
      const container = new MockElement('div');
      container.appendChild(new MockText('Sentence with a highlight to delete externally.'));

      const existingAnnotation: Annotation = {
        id: 'ann_ext_del',
        text: 'Sentence with a highlight',
        prefix: '',
        suffix: '',
        color: 'blue',
        createdAt: '2026-11-24T10:00:00Z',
        updatedAt: '2026-11-24T10:00:00Z',
      };

      (global as any).fetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (init?.method === 'POST') {
          return {
            ok: false,
            status: 404,
            headers: { get: () => 'application/json' },
            json: async () => ({
              ok: false,
              obsolete: true,
              code: 'OBSOLETE_UPDATE',
              error: 'Annotation not found',
              annotations: [],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => [existingAnnotation],
        };
      });

      const manager = new AnnotationManager('author/post-obsolete', container as any);
      await manager.init();
      expect(manager.getAnnotations()).toHaveLength(1);

      await manager.updateAnnotation('ann_ext_del', { note: 'Edited after remote delete' });
      expect(manager.getAnnotations()).toEqual([]);
      expect(manager.getPersistenceStatus().kind).toBe('confirmed');
      expect(container.querySelectorAll('mark.annotation-highlight')).toHaveLength(0);
      manager.destroy();
    });

    it('treats non-JSON 200 HTML fallback on DELETE as unavailable and keeps delete queued', async () => {
      const adapter = createAnnotationApiAdapter();
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
      });
      (globalThis as unknown as { fetch: typeof fetch }).fetch =
        fetchMock as unknown as typeof fetch;

      const deleteResult = await adapter.sendOperation('author/post-static', {
        opId: 'op_del_html',
        type: 'delete',
        itemId: 'ann_static_1',
        queuedAt: '2026-11-24T21:00:00Z',
      });

      expect(deleteResult).toEqual({ status: 'unavailable' });

      const container = new MockElement('div');
      container.appendChild(new MockText('Static fallback highlight paragraph.'));
      saveLocalAnnotations('author/post-static', [
        {
          id: 'ann_static_1',
          text: 'Static fallback',
          prefix: '',
          suffix: '',
          color: 'yellow',
          createdAt: '2026-11-24T20:00:00Z',
          updatedAt: '2026-11-24T20:00:00Z',
        },
      ]);

      const staticFetchMock = vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
      }));
      (globalThis as unknown as { fetch: typeof fetch }).fetch =
        staticFetchMock as unknown as typeof fetch;

      const manager = new AnnotationManager(
        'author/post-static',
        container as unknown as HTMLElement
      );
      await manager.init();
      await manager.deleteAnnotation('ann_static_1');

      expect(manager.getPersistenceStatus().kind).toBe('local-only');
      expect(manager.getAnnotations()).toEqual([]);
      const storedPendingMap = JSON.parse(mockStorage.get(PENDING_STORAGE_KEY) ?? '{}') as Record<
        string,
        Array<{ type: string; itemId: string }>
      >;
      expect(storedPendingMap['author/post-static']).toHaveLength(1);
      expect(storedPendingMap['author/post-static'][0]).toMatchObject({
        type: 'delete',
        itemId: 'ann_static_1',
      });
      manager.destroy();
    });

    it('omits empty-string createdAt and updatedAt timestamps on POST payloads', async () => {
      const adapter = createAnnotationApiAdapter();
      const postFetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          ok: true,
          annotation: {
            id: 'ann_no_ts',
            text: 'Legacy cached quote',
            prefix: '',
            suffix: '',
            color: 'blue',
            createdAt: '2026-11-24T21:35:00Z',
            updatedAt: '2026-11-24T21:35:00Z',
          },
          annotations: [],
        }),
      });
      (globalThis as unknown as { fetch: typeof fetch }).fetch =
        postFetchMock as unknown as typeof fetch;

      const postResult = await adapter.sendOperation('author/post-legacy', {
        opId: 'op_create_legacy',
        type: 'create',
        itemId: 'ann_no_ts',
        item: {
          id: 'ann_no_ts',
          text: 'Legacy cached quote',
          prefix: '',
          suffix: '',
          color: 'blue',
          createdAt: '',
          updatedAt: '   ',
        },
        queuedAt: '2026-11-24T21:35:00Z',
      });

      expect(postResult.status).toBe('ok');
      expect(postFetchMock).toHaveBeenCalledTimes(1);
      const requestOptions = postFetchMock.mock.calls[0][1] as { body: string };
      const parsedBody = JSON.parse(requestOptions.body) as {
        slug: string;
        operation: string;
        annotation: Record<string, unknown>;
      };
      expect(parsedBody.slug).toBe('author/post-legacy');
      expect(parsedBody.operation).toBe('create');
      expect('createdAt' in parsedBody.annotation).toBe(false);
      expect('updatedAt' in parsedBody.annotation).toBe(false);
    });

    it('synchronizes header badge and floating navigation notes button in updateUI', () => {
      const container = new MockElement('div');
      const manager = new AnnotationManager('author/post-sync', container as any);

      const headerCountBadge = new MockElement('span');
      const headerToggleButton = new MockElement('button');
      const floatingNotesBadge = new MockElement('span');
      const floatingNotesToggle = new MockElement('button');
      const floatingNotesTooltip = new MockElement('span');
      const drawerCountElement = new MockElement('span');

      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) => {
        if (id === 'post-notes-count') return headerCountBadge;
        if (id === 'post-notes-toggle') return headerToggleButton;
        if (id === 'floating-notes-badge') return floatingNotesBadge;
        if (id === 'floating-notes-toggle') return floatingNotesToggle;
        if (id === 'floating-notes-tooltip') return floatingNotesTooltip;
        if (id === 'drawer-notes-count') return drawerCountElement;
        return null;
      };

      try {
        manager.updateUI();

        expect(headerCountBadge.textContent).toBe('0 notes');
        expect(headerToggleButton.getAttribute('data-count')).toBe('0');
        expect(floatingNotesBadge.textContent).toBe('0');
        expect(floatingNotesBadge.getAttribute('data-count')).toBe('0');
        expect(floatingNotesToggle.getAttribute('data-count')).toBe('0');
        expect(floatingNotesToggle.classList.contains('is-hidden')).toBe(true);
        expect(floatingNotesTooltip.textContent).toBe('Notes');
        expect(drawerCountElement.textContent).toBe('0');
      } finally {
        (global as any).document.getElementById = originalGetElementById;
      }
    });

    it('toggles drawer state open and closed via toggleDrawer', () => {
      const container = new MockElement('div');
      const manager = new AnnotationManager('author/post-toggle', container as any);

      const mockDrawer = new MockElement('aside');
      const mockBackdrop = new MockElement('div');

      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) => {
        if (id === 'annotations-drawer') return mockDrawer;
        if (id === 'annotations-backdrop') return mockBackdrop;
        return null;
      };

      try {
        // Initially closed
        expect(mockDrawer.classList.contains('open')).toBe(false);

        // Open
        manager.toggleDrawer();
        expect(mockDrawer.classList.contains('open')).toBe(true);
        expect(mockDrawer.getAttribute('aria-hidden')).toBe('false');
        expect(mockBackdrop.classList.contains('open')).toBe(true);

        // Close
        manager.toggleDrawer();
        expect(mockDrawer.classList.contains('open')).toBe(false);
        expect(mockDrawer.getAttribute('aria-hidden')).toBe('true');
        expect(mockBackdrop.classList.contains('open')).toBe(false);
      } finally {
        (global as any).document.getElementById = originalGetElementById;
      }
    });
  });

  // --------------------------------------------------------------------------
  // 11. mountAnnotations helper
  // --------------------------------------------------------------------------
  describe('mountAnnotations()', () => {
    it('returns null if document is undefined or drawer element missing', () => {
      const originalDocument = (global as any).document;
      delete (global as any).document;
      expect(mountAnnotations()).toBeNull();
      (global as any).document = originalDocument;
    });

    it('returns null if drawer has no data-slug', () => {
      const mockDrawer = new MockElement('aside');
      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) =>
        id === 'annotations-drawer' ? mockDrawer : null;
      expect(mountAnnotations()).toBeNull();
      (global as any).document.getElementById = originalGetElementById;
    });
  });

  // --------------------------------------------------------------------------
  // 12. Coordinated Vocabulary Rendering, Gestures, Popover & Tabs
  // --------------------------------------------------------------------------
  describe('dictionary popover, coordinated marks, shared gestures, and drawer tabs', () => {
    function makeVocabItem(overrides: Partial<VocabularyItem> = {}): VocabularyItem {
      return {
        id: 'voc_test_1',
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
        createdAt: '2026-11-26T20:00:00Z',
        updatedAt: '2026-11-26T20:00:00Z',
        ...overrides,
      };
    }

    function collectRenderedText(node: MockNode): string {
      if (node.nodeType === MockNode.TEXT_NODE) {
        return node.nodeValue ?? '';
      }
      const elem = node as MockElement;
      if (elem.classList.contains('vocabulary-circle-svg')) {
        return '';
      }
      return elem.childNodes.map((child) => collectRenderedText(child)).join('');
    }

    it('renders overlapping, split-inline, and repeated vocabulary + annotation marks without duplicating SVGs', () => {
      const container = new MockElement('div');
      const em = new FakeInline('em', 'epi');
      const strong = new FakeInline('strong', 'stemic');
      container.appendChild(new MockText('An '));
      container.appendChild(em);
      container.appendChild(strong);
      container.appendChild(new MockText(' bottleneck inside an important passage.'));

      const annotation: Annotation = {
        id: 'ann_overlap',
        text: 'An epistemic bottleneck',
        prefix: '',
        suffix: ' inside',
        color: 'yellow',
        createdAt: '2026-11-26T20:00:00Z',
        updatedAt: '2026-11-26T20:00:00Z',
      };
      const vocab = makeVocabItem({
        id: 'voc_split',
        prefix: 'An ',
        suffix: ' bottleneck inside',
      });

      const anchoredIds = renderProseMarks(
        container as unknown as HTMLElement,
        [annotation],
        [vocab]
      );
      expect(anchoredIds.has('voc_split')).toBe(true);
      expect(buildTextMap(container as unknown as HTMLElement).fullText).toBe(
        'An epistemic bottleneck inside an important passage.'
      );
      expect(collectRenderedText(container)).toBe(
        'An epistemic bottleneck inside an important passage.'
      );
      expect(container.querySelectorAll('mark.vocabulary-word')).toHaveLength(2);
      expect(container.querySelectorAll('.vocabulary-circle-svg')).toHaveLength(2);

      // Repeated coordinated render stays idempotent
      renderProseMarks(container as unknown as HTMLElement, [annotation], [vocab]);
      expect(container.querySelectorAll('.vocabulary-circle-svg')).toHaveLength(2);

      // Removing vocabulary preserves highlight & inline formatting; removing highlight preserves text
      removeVocabularyMark(container as unknown as HTMLElement, 'voc_split');
      expect(container.querySelectorAll('mark.vocabulary-word')).toHaveLength(0);
      expect(container.querySelectorAll('.vocabulary-circle-svg')).toHaveLength(0);
      expect(container.querySelectorAll('mark.annotation-highlight').length).toBeGreaterThan(0);

      // Render vocab first, then both via renderProseMarks; SVG stays excluded from flat text map
      renderVocabularyMarks(container as unknown as HTMLElement, [vocab]);
      expect(buildTextMap(container as unknown as HTMLElement).fullText).toBe(
        'An epistemic bottleneck inside an important passage.'
      );
      clearVocabularyMarks(container as unknown as HTMLElement);
      expect(container.querySelectorAll('.vocabulary-circle-svg')).toHaveLength(0);

      // Confidence check refuses to attach unmatched word to an unrelated occurrence
      expect(
        findVocabularyMatch(
          'An unrelated occurrence of epistemic is here.',
          'epistemic',
          'Completely different context ',
          ' that disappeared.'
        )
      ).toBeNull();
    });

    it('routes double-clicks inside highlights, triple-clicks, drags, right-clicks, and saved marks cleanly', async () => {
      const container = new MockElement('div');
      const p = new MockElement('p');
      const sentenceNode = new MockText('Consider epistemic humility in complex engineering systems.');
      p.appendChild(sentenceNode);
      container.appendChild(p);

      const toolbar = new MockElement('div');
      const popover = new MockElement('div');
      popover.setAttribute('hidden', '');
      const wordHeading = new MockElement('h2');
      const popoverBody = new MockElement('div');
      const saveButton = new MockElement('button');
      const savedBadge = new MockElement('span');
      savedBadge.setAttribute('hidden', '');
      const removeButton = new MockElement('button');
      removeButton.setAttribute('hidden', '');
      const backButton = new MockElement('button');
      const audioButton = new MockElement('button');

      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) => {
        if (id === 'annotation-toolbar') return toolbar;
        if (id === 'dictionary-popover') return popover;
        if (id === 'dictionary-word') return wordHeading;
        if (id === 'dictionary-body') return popoverBody;
        if (id === 'dictionary-save-word-btn') return saveButton;
        if (id === 'dictionary-saved-badge') return savedBadge;
        if (id === 'dictionary-remove-word-btn') return removeButton;
        if (id === 'dictionary-back-btn') return backButton;
        if (id === 'dictionary-audio-btn') return audioButton;
        return null;
      };

      const fetchMock = (global as any).fetch as ReturnType<typeof vi.fn>;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                id: 'ann_existing',
                text: 'Consider epistemic humility',
                prefix: '',
                suffix: ' in complex',
                color: 'yellow',
                createdAt: '2026-11-26T10:00:00Z',
                updatedAt: '2026-11-26T10:00:00Z',
              },
            ],
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.includes('api.dictionaryapi.dev')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'epistemic',
                phonetic: '/ˌɛpɪˈstɛmɪk/',
                meanings: [
                  {
                    partOfSpeech: 'adjective',
                    definitions: [
                      { definition: 'Relating to knowledge.' },
                      { definition: 'Relating to validation.' },
                    ],
                  },
                ],
              },
            ],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager('author/post-routing', container as any);
        await manager.init();

        const highlightMark = container.querySelector('mark.annotation-highlight')!;
        expect(highlightMark).not.toBeNull();

        // 1. Open highlight toolbar first via single click on highlight mark
        (global as any).window.getSelection = () => ({ isCollapsed: true, rangeCount: 0 });
        container.dispatchEvent('click', { button: 0, target: highlightMark });
        expect(toolbar.classList.contains('visible')).toBe(true);

        // 2. Right-button pointer does not open popover or toolbar
        const insideTextNode = highlightMark.childNodes[0] as MockText;
        (global as any).window.getSelection = () => ({
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => ({
            commonAncestorContainer: highlightMark,
            startContainer: insideTextNode,
            startOffset: 9,
            endContainer: insideTextNode,
            endOffset: 18,
            toString: () => 'epistemic',
            getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 30, right: 80, width: 70, height: 20 }),
          }),
          removeAllRanges: vi.fn(),
        });
        container.dispatchEvent('mousedown', { button: 2, clientX: 20, clientY: 20, detail: 2 });
        container.dispatchEvent('mouseup', { button: 2, clientX: 20, clientY: 20, detail: 2 });
        expect(popover.hasAttribute('hidden')).toBe(true);

        // 3. Left double-click INSIDE existing highlight while toolbar is open routes to dictionary
        container.dispatchEvent('mousedown', { button: 0, clientX: 20, clientY: 20, detail: 2 });
        container.dispatchEvent('mouseup', { button: 0, clientX: 20, clientY: 20, detail: 2 });
        expect(toolbar.classList.contains('visible')).toBe(false);
        expect(popover.hasAttribute('hidden')).toBe(false);

        await vi.waitFor(() => {
          expect(wordHeading.textContent).toBe('epistemic');
          expect((saveButton as unknown as { disabled?: boolean }).disabled).toBe(false);
        });

        // Suppressed click immediately after double-click must not reopen highlight toolbar
        container.dispatchEvent('click', { button: 0, target: highlightMark });
        expect(toolbar.classList.contains('visible')).toBe(false);

        // 4. Triple-click expands selection, cancels dictionary session, and opens highlight toolbar
        container.dispatchEvent('mousedown', { button: 0, clientX: 20, clientY: 20, detail: 3 });
        container.dispatchEvent('mouseup', { button: 0, clientX: 20, clientY: 20, detail: 3 });
        expect(popover.hasAttribute('hidden')).toBe(true);
        expect(toolbar.classList.contains('visible')).toBe(true);

        // 5. Reopen dictionary via double-click and save word; verify ink circle inside highlight
        container.dispatchEvent('mousedown', { button: 0, clientX: 20, clientY: 20, detail: 2 });
        container.dispatchEvent('mouseup', { button: 0, clientX: 20, clientY: 20, detail: 2 });
        await vi.waitFor(() => {
          expect((saveButton as unknown as { disabled?: boolean }).disabled).toBe(false);
        });
        fetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            ok: true,
            item: makeVocabItem({ id: 'voc_saved_in_hl', prefix: 'Consider ', suffix: ' humility in' }),
            items: [
              makeVocabItem({ id: 'voc_saved_in_hl', prefix: 'Consider ', suffix: ' humility in' }),
            ],
          }),
        });
        await manager.saveCurrentDictionaryWord();
        expect(container.querySelectorAll('mark.vocabulary-word').length).toBe(1);

        // 6. Drag starting on circled word routes to highlight toolbar, not circled-word popover
        const vocabMark = container.querySelector('mark.vocabulary-word')!;
        const vocabTextNode = vocabMark.childNodes[0] as MockText;
        (global as any).window.getSelection = () => ({
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => ({
            commonAncestorContainer: vocabMark,
            startContainer: vocabTextNode,
            startOffset: 0,
            endContainer: vocabTextNode,
            endOffset: 'epistemic'.length,
            toString: () => 'epistemic',
            getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 30, right: 80, width: 70, height: 20 }),
          }),
          removeAllRanges: vi.fn(),
        });
        container.dispatchEvent('mousedown', { button: 0, clientX: 10, clientY: 10, detail: 1 });
        container.dispatchEvent('mousemove', { clientX: 90, clientY: 10 });
        container.dispatchEvent('mouseup', { button: 0, clientX: 90, clientY: 10, detail: 1 });
        expect(toolbar.classList.contains('visible')).toBe(true);
        expect(popover.hasAttribute('hidden')).toBe(true);

        // 7. Single-clicking circled word inside highlight opens saved dictionary view cleanly
        (global as any).window.getSelection = () => ({ isCollapsed: true, rangeCount: 0 });
        container.dispatchEvent('mousedown', { button: 0, clientX: 15, clientY: 15, detail: 1 });
        container.dispatchEvent('mouseup', { button: 0, clientX: 15, clientY: 15, detail: 1 });
        container.dispatchEvent('click', { button: 0, target: vocabMark });
        expect(popover.hasAttribute('hidden')).toBe(false);
        expect(saveButton.hasAttribute('hidden')).toBe(true);
        expect(savedBadge.hasAttribute('hidden')).toBe(false);
        expect(removeButton.hasAttribute('hidden')).toBe(false);
        expect(toolbar.classList.contains('visible')).toBe(false);

        // 8. Native link containing a saved word preserves link navigation without intercepting click
        const linkElement = new MockElement('a');
        linkElement.setAttribute('href', 'https://example.com');
        const linkTextWrapper = new MockElement('mark');
        linkTextWrapper.className = 'vocabulary-word';
        linkTextWrapper.setAttribute('data-vocab-id', 'voc_saved_in_hl');
        linkElement.appendChild(linkTextWrapper);
        container.appendChild(linkElement);

        popover.setAttribute('hidden', '');
        container.dispatchEvent('click', { button: 0, target: linkTextWrapper });
        expect(popover.hasAttribute('hidden')).toBe(true);

        expect(mockStorage.get(VOCABULARY_PENDING_STORAGE_KEY)).toBeDefined();
        manager.destroy();
      } finally {
        (global as any).document.getElementById = originalGetElementById;
      }
    });

    it('manages synonym navigation without saving synonyms and keeps drawer tabs & statuses independent', async () => {
      const container = new MockElement('div');
      container.appendChild(new MockText('An epistemic argument with clear framing.'));

      const popover = new MockElement('div');
      popover.setAttribute('hidden', '');
      const wordHeading = new MockElement('h2');
      const saveButton = new MockElement('button');
      const synonymNotice = new MockElement('p');
      synonymNotice.setAttribute('hidden', '');
      const savedBadge = new MockElement('span');
      savedBadge.setAttribute('hidden', '');
      const removeButton = new MockElement('button');
      removeButton.setAttribute('hidden', '');
      const backButton = new MockElement('button');
      backButton.setAttribute('hidden', '');
      const popoverBody = new MockElement('div');

      const notesTab = new MockElement('button');
      const vocabTab = new MockElement('button');
      const notesPanel = new MockElement('div');
      const vocabPanel = new MockElement('div');
      vocabPanel.setAttribute('hidden', '');
      const exportButton = new MockElement('button');
      const notesStatusBar = new MockElement('div');
      const notesStatusMsg = new MockElement('span');
      const notesRetryBtn = new MockElement('button');
      const vocabStatusBar = new MockElement('div');
      const vocabStatusMsg = new MockElement('span');
      const vocabRetryBtn = new MockElement('button');
      const vocabEmptyState = new MockElement('div');
      const vocabList = new MockElement('div');

      const originalGetElementById = (global as any).document.getElementById;
      (global as any).document.getElementById = (id: string) => {
        const lookupMap: Record<string, MockElement> = {
          'dictionary-popover': popover,
          'dictionary-word': wordHeading,
          'dictionary-save-word-btn': saveButton,
          'dictionary-saved-badge': savedBadge,
          'dictionary-remove-word-btn': removeButton,
          'dictionary-synonym-notice': synonymNotice,
          'dictionary-back-btn': backButton,
          'dictionary-body': popoverBody,
          'drawer-tab-notes': notesTab,
          'drawer-tab-vocabulary': vocabTab,
          'drawer-panel-notes': notesPanel,
          'drawer-panel-vocabulary': vocabPanel,
          'drawer-export-btn': exportButton,
          'annotations-sync-status': notesStatusBar,
          'annotations-sync-message': notesStatusMsg,
          'annotations-sync-retry': notesRetryBtn,
          'vocabulary-sync-status': vocabStatusBar,
          'vocabulary-sync-message': vocabStatusMsg,
          'vocabulary-sync-retry': vocabRetryBtn,
          'vocabulary-empty-state': vocabEmptyState,
          'vocabulary-list': vocabList,
        };
        return lookupMap[id] ?? null;
      };

      const fetchMock = (global as any).fetch as ReturnType<typeof vi.fn>;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: false,
            status: 503,
            headers: { get: () => 'application/json' },
            json: async () => ({ error: 'Notes offline' }),
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [makeVocabItem({ id: 'voc_saved_root' })],
          };
        }
        if (url.includes('cognitive')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'cognitive',
                meanings: [{ partOfSpeech: 'adjective', definitions: [{ definition: 'Mental.' }] }],
              },
            ],
          };
        }
        return { ok: false, status: 404 };
      });

      saveLocalAnnotations('author/post-tabs', [
        {
          id: 'ann_cached_tabs',
          text: 'An epistemic',
          prefix: '',
          suffix: ' argument',
          color: 'yellow',
          createdAt: '2026-11-26T10:00:00Z',
          updatedAt: '2026-11-26T10:00:00Z',
        },
      ]);

      try {
        const manager = new AnnotationManager('author/post-tabs', container as any);
        await manager.init();

        // Annotations errored while vocabulary succeeded -> statuses stay independent across tab switches
        expect(manager.getPersistenceStatus().kind).toBe('sync-error');
        expect(manager.getVocabularyStatus().kind).toBe('confirmed');

        manager.switchDrawerTab('vocabulary', { focusTab: true });
        expect(manager.getActiveDrawerTab()).toBe('vocabulary');
        expect(vocabTab.getAttribute('aria-selected')).toBe('true');
        expect(notesTab.getAttribute('aria-selected')).toBe('false');
        expect(exportButton.getAttribute('aria-label')).toBe('Export Vocabulary');
        expect(manager.getPersistenceStatus().kind).toBe('sync-error');

        // Reopen saved root word -> Navigate to synonym -> Back restores root saved state cleanly
        expect(manager.openSavedVocabularyPopover('voc_saved_root')).toBe(true);
        expect(saveButton.hasAttribute('hidden')).toBe(true);
        expect(savedBadge.hasAttribute('hidden')).toBe(false);
        expect(removeButton.hasAttribute('hidden')).toBe(false);

        await manager.navigateToDictionarySynonym('cognitive');
        expect(wordHeading.textContent).toBe('cognitive');
        expect(saveButton.hasAttribute('hidden')).toBe(true);
        expect(savedBadge.hasAttribute('hidden')).toBe(true);
        expect(removeButton.hasAttribute('hidden')).toBe(true);
        expect(synonymNotice.hasAttribute('hidden')).toBe(false);
        expect(backButton.hasAttribute('hidden')).toBe(false);
        expect(await manager.saveCurrentDictionaryWord()).toBeNull();

        manager.navigateDictionaryBack();
        expect(wordHeading.textContent).toBe('epistemic');
        expect(saveButton.hasAttribute('hidden')).toBe(true);
        expect(savedBadge.hasAttribute('hidden')).toBe(false);
        expect(removeButton.hasAttribute('hidden')).toBe(false);
        expect(backButton.hasAttribute('hidden')).toBe(true);

        manager.destroy();
      } finally {
        (global as any).document.getElementById = originalGetElementById;
      }
    });

    it('dismisses popover on plain prose click, keeps anchor position on scroll, omits button role inside links, and prevents mobile jump focus theft', async () => {
      const container = new MockElement('div');
      const plainParagraph = new MockElement('p');
      plainParagraph.appendChild(new MockText('Plain prose alongside '));
      const linkElement = new MockElement('a');
      linkElement.setAttribute('href', 'https://example.com');
      const linkWordText = new MockText('linkedword');
      linkElement.appendChild(linkWordText);
      plainParagraph.appendChild(linkElement);
      plainParagraph.appendChild(new MockText(' and heuristic clarity.'));
      container.appendChild(plainParagraph);

      // Verify wrapVocabularyRange skips interactive button attributes inside <a href>
      const initialMap = buildTextMap(container as unknown as HTMLElement);
      const linkStart = initialMap.fullText.indexOf('linkedword');
      const wrappedInLink = wrapVocabularyRange(
        initialMap.textNodes,
        linkStart,
        linkStart + 'linkedword'.length,
        { id: 'voc_in_link', word: 'linkedword', surfaceText: 'linkedword' }
      );
      expect(wrappedInLink).toHaveLength(1);
      expect(wrappedInLink[0].hasAttribute('role')).toBe(false);
      expect(wrappedInLink[0].hasAttribute('tabindex')).toBe(false);
      expect(wrappedInLink[0].hasAttribute('aria-label')).toBe(false);

      const outsideMap = buildTextMap(container as unknown as HTMLElement);
      const outsideStart = outsideMap.fullText.indexOf('heuristic');
      const wrappedOutsideLink = wrapVocabularyRange(
        outsideMap.textNodes,
        outsideStart,
        outsideStart + 'heuristic'.length,
        { id: 'voc_outside', word: 'heuristic', surfaceText: 'heuristic' }
      );
      expect(wrappedOutsideLink[0].getAttribute('role')).toBe('button');
      expect(wrappedOutsideLink[0].getAttribute('tabindex')).toBe('0');

      const toolbar = new MockElement('div');
      const popover = new MockElement('div');
      popover.setAttribute('hidden', '');
      const wordHeading = new MockElement('h2');
      const popoverBody = new MockElement('div');
      const saveButton = new MockElement('button');
      const savedBadge = new MockElement('span');
      savedBadge.setAttribute('hidden', '');
      const removeButton = new MockElement('button');
      removeButton.setAttribute('hidden', '');
      const drawer = new MockElement('aside');
      const backdrop = new MockElement('div');
      const vocabTrigger = new MockElement('button');

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const globalWin = (globalThis as unknown as { window: Record<string, unknown> }).window;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        const lookupMap: Record<string, MockElement> = {
          'annotation-toolbar': toolbar,
          'dictionary-popover': popover,
          'dictionary-word': wordHeading,
          'dictionary-body': popoverBody,
          'dictionary-save-word-btn': saveButton,
          'dictionary-saved-badge': savedBadge,
          'dictionary-remove-word-btn': removeButton,
          'annotations-drawer': drawer,
          'annotations-backdrop': backdrop,
          'post-vocab-toggle': vocabTrigger,
        };
        return lookupMap[id] ?? null;
      };

      const windowListeners = new Map<string, Array<(event?: unknown) => void>>();
      const originalWindowAddEventListener = globalWin.addEventListener;
      globalWin.addEventListener = (type: string, listener: (event?: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(listener);
        windowListeners.set(type, list);
      };

      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.includes('api.dictionaryapi.dev')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'heuristic',
                meanings: [
                  {
                    partOfSpeech: 'noun',
                    definitions: [
                      { definition: 'First selected sense.' },
                      { definition: 'Second omitted sense.' },
                    ],
                  },
                ],
              },
            ],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager(
          'author/post-polish',
          container as unknown as HTMLElement
        );
        await manager.init();

        // Double-click word with trailing whitespace ("heuristic ") -> trims surfaceText & keeps popover anchored on scroll
        const updatedTextNodes = buildTextMap(container as unknown as HTMLElement).textNodes;
        const targetNode = updatedTextNodes.find((mapping) =>
          mapping.node.nodeValue?.includes('heuristic')
        )!.node;
        const wordStart = targetNode.nodeValue!.indexOf('heuristic');
        const selectionMock = {
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => ({
            commonAncestorContainer: plainParagraph,
            startContainer: targetNode,
            startOffset: wordStart,
            endContainer: targetNode,
            endOffset: wordStart + 'heuristic '.length,
            toString: () => 'heuristic ',
            getBoundingClientRect: () => ({
              top: 200,
              left: 100,
              bottom: 220,
              right: 180,
              width: 80,
              height: 20,
            }),
          }),
          removeAllRanges: vi.fn(),
        };
        globalWin.scrollY = 0;
        globalWin.getSelection = () => selectionMock;

        expect(
          manager.openDictionaryForSelection(
            selectionMock as unknown as Selection,
            selectionMock.getRangeAt() as unknown as Range
          )
        ).toBe(true);
        const topBeforeScroll = popover.style.top;

        await vi.waitFor(() => {
          expect(popoverBody.innerHTML).toContain('dictionary-definition-checkbox');
          expect((saveButton as unknown as { disabled?: boolean }).disabled).toBe(false);
        });

        // Scrolling down 120px must keep document-relative popover top unchanged (not drifting +120px)
        globalWin.scrollY = 120;
        for (const scrollHandler of windowListeners.get('scroll') ?? []) {
          scrollHandler({});
        }
        expect(popover.style.top).toBe(topBeforeScroll);

        // Saving with a selected sense re-renders popover without checkboxes and trims whitespace
        const savedPayloadCapture: Array<{ item?: VocabularyItem }> = [];
        fetchMock.mockImplementationOnce(async (_url: string, init?: { body?: string }) => {
          const parsedBody = init?.body ? (JSON.parse(init.body) as { item?: VocabularyItem }) : {};
          savedPayloadCapture.push(parsedBody);
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              ok: true,
              item: parsedBody.item,
              items: parsedBody.item ? [parsedBody.item] : [],
            }),
          };
        });
        (manager as unknown as { dictionarySelectedSenseKeys: Set<string> }).dictionarySelectedSenseKeys.add(
          '0:0'
        );
        saveButton.focus();
        expect(globalDoc.activeElement).toBe(saveButton);
        const savedItem = await manager.saveCurrentDictionaryWord();
        expect(savedItem).not.toBeNull();
        expect(savedItem!.surfaceText).toBe('heuristic');
        expect(savedItem!.suffix.startsWith(' ')).toBe(true);
        expect(savedPayloadCapture[0].item?.surfaceText).toBe('heuristic');
        expect(popoverBody.innerHTML).not.toContain('dictionary-definition-checkbox');
        expect(popoverBody.innerHTML).toContain('First selected sense.');
        expect(popoverBody.innerHTML).not.toContain('Second omitted sense.');
        expect(saveButton.hasAttribute('hidden')).toBe(true);
        expect(savedBadge.hasAttribute('hidden')).toBe(false);
        expect(removeButton.hasAttribute('hidden')).toBe(false);
        expect(globalDoc.activeElement).toBe(wordHeading);

        // Single click on plain prose dismisses open Dictionary popover
        globalWin.getSelection = () => ({ isCollapsed: true, rangeCount: 0 });
        container.dispatchEvent('click', { button: 0, target: plainParagraph });
        expect(popover.hasAttribute('hidden')).toBe(true);

        // Mobile jumpToVocabularyWord closes drawer without focusing header trigger
        globalWin.innerWidth = 375;
        vocabTrigger.focusCount = 0;
        manager.openDrawer('vocabulary', vocabTrigger as unknown as HTMLElement);
        expect(drawer.getAttribute('aria-modal')).toBe('true');

        const liveSavedMark = container.querySelector(
          `mark.vocabulary-word[data-vocab-id="${savedItem!.id}"]`
        ) as MockElement & { scrollIntoView?: ReturnType<typeof vi.fn> };
        liveSavedMark.scrollIntoView = vi.fn();
        vocabTrigger.focusCount = 0;
        manager.jumpToVocabularyWord(savedItem!.id);

        expect(liveSavedMark.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(drawer.classList.contains('open')).toBe(false);
        expect(drawer.hasAttribute('aria-modal')).toBe(false);
        expect(vocabTrigger.focusCount).toBe(0);

        manager.destroy();
      } finally {
        globalDoc.getElementById = originalGetElementById;
        globalWin.addEventListener = originalWindowAddEventListener;
      }
    });

    it('cancels export feedback timer when switching tabs so button keeps the active tab label', async () => {
      vi.useFakeTimers();
      const container = new MockElement('div');
      const exportButton = new MockElement('button');
      const notesTab = new MockElement('button');
      const vocabTab = new MockElement('button');
      const notesPanel = new MockElement('div');
      const vocabPanel = new MockElement('div');

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        if (id === 'drawer-export-btn') return exportButton;
        if (id === 'drawer-tab-notes') return notesTab;
        if (id === 'drawer-tab-vocabulary') return vocabTab;
        if (id === 'drawer-panel-notes') return notesPanel;
        if (id === 'drawer-panel-vocabulary') return vocabPanel;
        return null;
      };

      const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: vi.fn(async () => undefined),
          },
        },
      });

      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => [],
      });

      try {
        const manager = new AnnotationManager(
          'author/post-export-tab',
          container as unknown as HTMLElement
        );
        await manager.init();

        manager.switchDrawerTab('vocabulary', { focusTab: false });
        expect(exportButton.getAttribute('aria-label')).toBe('Export Vocabulary');

        exportButton.dispatchEvent('click', {});
        await Promise.resolve();
        await Promise.resolve();
        expect(exportButton.innerHTML).toContain('Copied!');

        // Switch back to notes tab before 2s timer expires
        manager.switchDrawerTab('notes', { focusTab: false });
        expect(exportButton.getAttribute('aria-label')).toBe('Export Notes');
        expect(exportButton.innerHTML).toContain('Export Notes');

        await vi.advanceTimersByTimeAsync(2500);
        expect(exportButton.getAttribute('aria-label')).toBe('Export Notes');
        expect(exportButton.innerHTML).toContain('Export Notes');

        manager.destroy();
      } finally {
        vi.useRealTimers();
        globalDoc.getElementById = originalGetElementById;
        if (originalNavigatorDescriptor) {
          Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
        } else {
          delete (globalThis as Record<string, unknown>).navigator;
        }
      }
    });

    it('does not dismiss a newer lookup when a delayed delete completes, and preserves list focus on status-only updates', async () => {
      const container = new MockElement('div');
      const paragraph = new MockElement('p');
      const textNode = new MockText('An epistemic frame and pragmatic choice.');
      paragraph.appendChild(textNode);
      container.appendChild(paragraph);

      const popover = new MockElement('div');
      popover.setAttribute('hidden', '');
      const wordHeading = new MockElement('h2');
      const popoverBody = new MockElement('div');
      const saveButton = new MockElement('button');
      const savedBadge = new MockElement('span');
      savedBadge.setAttribute('hidden', '');
      const removeButton = new MockElement('button');
      removeButton.setAttribute('hidden', '');
      const vocabList = new MockElement('div');
      const vocabEmpty = new MockElement('div');
      const vocabStatusBar = new MockElement('div');
      const vocabStatusMsg = new MockElement('span');
      const vocabRetryBtn = new MockElement('button');

      let vocabInnerHtmlWrites = 0;
      let storedVocabHtml = '';
      Object.defineProperty(vocabList, 'innerHTML', {
        configurable: true,
        get: () => storedVocabHtml,
        set: (nextHtml: string) => {
          vocabInnerHtmlWrites += 1;
          storedVocabHtml = nextHtml;
        },
      });

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const globalWin = (globalThis as unknown as { window: Record<string, unknown> }).window;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        const lookupMap: Record<string, MockElement> = {
          'dictionary-popover': popover,
          'dictionary-word': wordHeading,
          'dictionary-body': popoverBody,
          'dictionary-save-word-btn': saveButton,
          'dictionary-saved-badge': savedBadge,
          'dictionary-remove-word-btn': removeButton,
          'vocabulary-list': vocabList,
          'vocabulary-empty-state': vocabEmpty,
          'vocabulary-sync-status': vocabStatusBar,
          'vocabulary-sync-message': vocabStatusMsg,
          'vocabulary-sync-retry': vocabRetryBtn,
        };
        return lookupMap[id] ?? null;
      };

      const savedRoot = makeVocabItem({
        id: 'voc_focus_1',
        word: 'epistemic',
        surfaceText: 'epistemic',
        prefix: 'An ',
        suffix: ' frame',
      });

      const deleteSyncGate = Promise.withResolvers<void>();
      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.startsWith('/api/vocabulary') && init?.method === 'DELETE') {
          await deleteSyncGate.promise;
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({ ok: true, deleted: 'voc_focus_1', existed: true, items: [] }),
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [savedRoot],
          };
        }
        if (url.includes('pragmatic')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'pragmatic',
                meanings: [{ partOfSpeech: 'adjective', definitions: [{ definition: 'Practical.' }] }],
              },
            ],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager(
          'author/post-focus-session',
          container as unknown as HTMLElement
        );
        await manager.init();
        const writesAfterInit = vocabInnerHtmlWrites;
        expect(writesAfterInit).toBeGreaterThanOrEqual(1);

        // Status-only persistence notification (pending -> confirmed with same item) must NOT rewrite list or steal focus
        const focusedAudioBtn = new MockElement('button');
        focusedAudioBtn.setAttribute('data-action', 'vocab-audio');
        focusedAudioBtn.setAttribute('data-vocab-id', 'voc_focus_1');
        vocabList.appendChild(focusedAudioBtn);
        focusedAudioBtn.focus();
        expect(globalDoc.activeElement).toBe(focusedAudioBtn);

        (
          manager as unknown as {
            _handleVocabularyStateChange: (items: VocabularyItem[], status: PersistenceStatus) => void;
          }
        )._handleVocabularyStateChange([savedRoot], {
          kind: 'pending',
          pendingCount: 1,
          message: 'Saving 1 change…',
          canRetry: true,
        });
        expect(vocabInnerHtmlWrites).toBe(writesAfterInit);
        expect(globalDoc.activeElement).toBe(focusedAudioBtn);

        // Re-rendering when a second item arrives must restore focus to matching [data-action][data-vocab-id]
        const replacementAudioBtn = new MockElement('button');
        const originalQuerySelector = vocabList.querySelector.bind(vocabList);
        vocabList.querySelector = (selector: string) => {
          if (selector === '[data-action="vocab-audio"][data-vocab-id="voc_focus_1"]') {
            return replacementAudioBtn;
          }
          return originalQuerySelector(selector);
        };
        const secondItem = makeVocabItem({
          id: 'voc_focus_2',
          word: 'pragmatic',
          surfaceText: 'pragmatic',
          prefix: 'frame and ',
          suffix: ' choice.',
        });
        (
          manager as unknown as {
            _handleVocabularyStateChange: (items: VocabularyItem[], status: PersistenceStatus) => void;
          }
        )._handleVocabularyStateChange([savedRoot, secondItem], {
          kind: 'confirmed',
          pendingCount: 0,
          message: '',
          canRetry: false,
        });
        expect(vocabInnerHtmlWrites).toBe(writesAfterInit + 1);
        expect(globalDoc.activeElement).toBe(replacementAudioBtn);

        // Delayed removal from popover: open "epistemic", click Remove while DELETE is in flight, then open "pragmatic"
        expect(manager.openSavedVocabularyPopover('voc_focus_1')).toBe(true);
        removeButton.dispatchEvent('click', {});

        const pragStart = textNode.nodeValue!.indexOf('pragmatic');
        const pragRange = {
          commonAncestorContainer: paragraph,
          startContainer: textNode,
          startOffset: pragStart,
          endContainer: textNode,
          endOffset: pragStart + 'pragmatic'.length,
          toString: () => 'pragmatic',
          getBoundingClientRect: () => ({
            top: 40,
            left: 40,
            bottom: 60,
            right: 120,
            width: 80,
            height: 20,
          }),
        };
        const pragSelection = {
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => pragRange,
          removeAllRanges: vi.fn(),
        };
        globalWin.getSelection = () => pragSelection;
        expect(
          manager.openDictionaryForSelection(
            pragSelection as unknown as Selection,
            pragRange as unknown as Range
          )
        ).toBe(true);

        // Complete delayed DELETE; the newer "pragmatic" lookup popover must remain open
        deleteSyncGate.resolve();
        await vi.waitFor(() => {
          expect(manager.getVocabularyStatus().kind).toBe('confirmed');
          expect(wordHeading.textContent).toBe('pragmatic');
        });
        expect(popover.hasAttribute('hidden')).toBe(false);

        manager.destroy();
      } finally {
        globalDoc.getElementById = originalGetElementById;
      }
    });

    it('moves focus to the dictionary heading on synonym, back, and retry navigation', async () => {
      const container = new MockElement('div');
      const paragraph = new MockElement('p');
      const textNode = new MockText('A quixotic plan and a transient failure.');
      paragraph.appendChild(textNode);
      container.appendChild(paragraph);

      const popover = new MockElement('div');
      popover.setAttribute('hidden', '');
      const wordHeading = new MockElement('h2');
      const backButton = new MockElement('button');
      backButton.setAttribute('hidden', '');
      const popoverBody = new MockElement('div');
      const saveButton = new MockElement('button');
      const synonymChip = new MockElement('button');
      const retryLookupButton = new MockElement('button');
      popoverBody.querySelector = (selector: string) => {
        if (selector === '#dictionary-lookup-retry-btn') {
          return retryLookupButton;
        }
        return null;
      };

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        const elementMap: Record<string, MockElement> = {
          'dictionary-popover': popover,
          'dictionary-word': wordHeading,
          'dictionary-back-btn': backButton,
          'dictionary-body': popoverBody,
          'dictionary-save-word-btn': saveButton,
        };
        return elementMap[id] ?? null;
      };

      let failTransientOnce = true;
      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.includes('quixotic')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'quixotic',
                meanings: [
                  {
                    partOfSpeech: 'adjective',
                    definitions: [{ definition: 'Exceedingly idealistic.', synonyms: ['idealistic'] }],
                  },
                ],
              },
            ],
          };
        }
        if (url.includes('idealistic')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'idealistic',
                meanings: [
                  {
                    partOfSpeech: 'adjective',
                    definitions: [{ definition: 'Characterized by idealism.' }],
                  },
                ],
              },
            ],
          };
        }
        if (url.includes('transient')) {
          if (failTransientOnce) {
            failTransientOnce = false;
            throw new Error('Temporary network outage');
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [
              {
                word: 'transient',
                meanings: [
                  {
                    partOfSpeech: 'adjective',
                    definitions: [{ definition: 'Lasting only for a short time.' }],
                  },
                ],
              },
            ],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager(
          'author/post-dict-focus',
          container as unknown as HTMLElement
        );
        await manager.init();

        const makeRange = (word: string) => {
          const wordStart = textNode.nodeValue!.indexOf(word);
          return {
            commonAncestorContainer: paragraph,
            startContainer: textNode,
            startOffset: wordStart,
            endContainer: textNode,
            endOffset: wordStart + word.length,
            toString: () => word,
            getBoundingClientRect: () => ({
              top: 40,
              left: 40,
              bottom: 60,
              right: 120,
              width: 80,
              height: 20,
            }),
          };
        };

        const firstRange = makeRange('quixotic');
        expect(
          manager.openDictionaryForSelection(
            {
              isCollapsed: false,
              rangeCount: 1,
              getRangeAt: () => firstRange,
              removeAllRanges: vi.fn(),
            } as unknown as Selection,
            firstRange as unknown as Range
          )
        ).toBe(true);

        await vi.waitFor(() => {
          expect(wordHeading.textContent).toBe('quixotic');
        });

        // Navigating to a synonym destroys synonymChip in #dictionary-body; focus must move to wordHeading
        synonymChip.focus();
        expect(globalDoc.activeElement).toBe(synonymChip);
        const focusCountBeforeSynonym = wordHeading.focusCount;
        await manager.navigateToDictionarySynonym('idealistic');
        expect(wordHeading.focusCount).toBeGreaterThan(focusCountBeforeSynonym);
        expect(globalDoc.activeElement).toBe(wordHeading);
        expect(backButton.hasAttribute('hidden')).toBe(false);

        // Navigating back hides backButton when returning to root; focus must move to wordHeading
        backButton.focus();
        expect(globalDoc.activeElement).toBe(backButton);
        const focusCountBeforeBack = wordHeading.focusCount;
        manager.navigateDictionaryBack();
        expect(wordHeading.focusCount).toBeGreaterThan(focusCountBeforeBack);
        expect(globalDoc.activeElement).toBe(wordHeading);
        expect(backButton.hasAttribute('hidden')).toBe(true);

        // Retrying a failed lookup replaces the Retry button; focus must move to wordHeading
        const retryRange = makeRange('transient');
        expect(
          manager.openDictionaryForSelection(
            {
              isCollapsed: false,
              rangeCount: 1,
              getRangeAt: () => retryRange,
              removeAllRanges: vi.fn(),
            } as unknown as Selection,
            retryRange as unknown as Range
          )
        ).toBe(true);

        await vi.waitFor(() => {
          expect(popoverBody.innerHTML).toContain('dictionary-lookup-retry-btn');
        });

        retryLookupButton.focus();
        expect(globalDoc.activeElement).toBe(retryLookupButton);
        const focusCountBeforeRetry = wordHeading.focusCount;
        retryLookupButton.dispatchEvent('click', {});
        expect(wordHeading.focusCount).toBeGreaterThan(focusCountBeforeRetry);
        expect(globalDoc.activeElement).toBe(wordHeading);

        await vi.waitFor(() => {
          expect(popoverBody.innerHTML).toContain('Lasting only for a short time.');
        });

        manager.destroy();
      } finally {
        globalDoc.getElementById = originalGetElementById;
      }
    });

    it('renders additional saved definitions inside a disclosure and skips disabled jump buttons on deletion focus', async () => {
      const container = new MockElement('div');
      const paragraph = new MockElement('p');
      const textNode = new MockText('Only lucid survives here.');
      paragraph.appendChild(textNode);
      container.appendChild(paragraph);

      const vocabList = new MockElement('div');
      const vocabEmpty = new MockElement('div');
      const vocabTab = new MockElement('button');

      const buildCardNode = (id: string, jumpDisabled: boolean) => {
        const card = new MockElement('article');
        card.className = 'vocabulary-card';
        card.setAttribute('data-vocab-id', id);

        const jumpButton = new MockElement('button');
        jumpButton.setAttribute('data-action', 'vocab-jump');
        jumpButton.setAttribute('data-vocab-id', id);
        if (jumpDisabled) {
          jumpButton.setAttribute('disabled', '');
          jumpButton.setAttribute('aria-disabled', 'true');
        }

        const audioButton = new MockElement('button');
        audioButton.setAttribute('data-action', 'vocab-audio');
        audioButton.setAttribute('data-vocab-id', id);

        const deleteButton = new MockElement('button');
        deleteButton.setAttribute('data-action', 'vocab-delete');
        deleteButton.setAttribute('data-vocab-id', id);

        card.appendChild(jumpButton);
        card.appendChild(audioButton);
        card.appendChild(deleteButton);
        return { card, jumpButton, audioButton, deleteButton };
      };

      const secondCard = buildCardNode('voc_unanchored', true);
      const originalQuerySelectorAll = vocabList.querySelectorAll.bind(vocabList);
      vocabList.querySelectorAll = (selector: string) => {
        if (selector === '.vocabulary-card') {
          return [secondCard.card];
        }
        return originalQuerySelectorAll(selector);
      };

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        if (id === 'vocabulary-list') return vocabList;
        if (id === 'vocabulary-empty-state') return vocabEmpty;
        if (id === 'drawer-tab-vocabulary') return vocabTab;
        return null;
      };

      const anchoredFirst = makeVocabItem({
        id: 'voc_anchored_first',
        word: 'lucid',
        surfaceText: 'lucid',
        prefix: 'Only ',
        suffix: ' survives',
      });
      const unanchoredMultiDef = makeVocabItem({
        id: 'voc_unanchored',
        word: 'arcane',
        surfaceText: 'arcane',
        prefix: 'missing context ',
        suffix: ' passage',
        meanings: [
          {
            partOfSpeech: 'adjective',
            definitions: [
              { definition: 'Understood by few.' },
              { definition: 'Mysterious or secret.', example: 'Arcane rituals.' },
              { definition: 'Requiring specialized knowledge.' },
            ],
          },
        ],
      });

      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.startsWith('/api/vocabulary') && init?.method === 'DELETE') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              ok: true,
              deleted: 'voc_anchored_first',
              existed: true,
              items: [unanchoredMultiDef],
            }),
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [anchoredFirst, unanchoredMultiDef],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager(
          'author/post-vocab-disclosure',
          container as unknown as HTMLElement
        );
        await manager.init();

        // Extra saved definitions must be reviewable in the drawer card HTML via <details>
        expect(vocabList.innerHTML).toContain('Passage unavailable');
        expect(vocabList.innerHTML).toContain('<details class="vocabulary-card-more">');
        expect(vocabList.innerHTML).toContain('<summary class="vocabulary-card-more-toggle">+2 more</summary>');
        expect(vocabList.innerHTML).toContain('Understood by few.');
        expect(vocabList.innerHTML).toContain('Mysterious or secret.');
        expect(vocabList.innerHTML).toContain('Arcane rituals.');
        expect(vocabList.innerHTML).toContain('Requiring specialized knowledge.');

        // Deleting first card leaves adjacent unanchored card whose jumpButton is disabled: focus must land on audioButton
        (manager as unknown as { pendingVocabFocusIndex: number | null }).pendingVocabFocusIndex = 0;
        await manager.deleteVocabularyItem('voc_anchored_first');
        expect(secondCard.jumpButton.focusCount).toBe(0);
        expect(globalDoc.activeElement).toBe(secondCard.audioButton);

        // If no control on the adjacent card is enabled, focus falls back to the Vocabulary tab
        secondCard.audioButton.setAttribute('disabled', '');
        secondCard.deleteButton.setAttribute('disabled', '');
        (manager as unknown as { pendingVocabFocusIndex: number | null }).pendingVocabFocusIndex = 0;
        manager.updateVocabularyUI();
        expect(globalDoc.activeElement).toBe(vocabTab);

        manager.destroy();
      } finally {
        globalDoc.getElementById = originalGetElementById;
      }
    });

    it('rerenders the vocabulary drawer when a secondary definition or its example changes without changing count', async () => {
      const container = new MockElement('div');
      const paragraph = new MockElement('p');
      paragraph.appendChild(new MockText('An arcane symbol.'));
      container.appendChild(paragraph);

      const vocabList = new MockElement('div');
      const vocabEmpty = new MockElement('div');

      const globalDoc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      const originalGetElementById = globalDoc.getElementById;
      globalDoc.getElementById = (id: string) => {
        if (id === 'vocabulary-list') return vocabList;
        if (id === 'vocabulary-empty-state') return vocabEmpty;
        return null;
      };

      const initialItem = makeVocabItem({
        id: 'voc_secondary_update',
        word: 'arcane',
        surfaceText: 'arcane',
        prefix: 'An ',
        suffix: ' symbol.',
        meanings: [
          {
            partOfSpeech: 'adjective',
            definitions: [
              { definition: 'Understood by few.' },
              { definition: 'Original second sense.', example: 'Original example.' },
            ],
          },
        ],
      });

      const fetchMock = (globalThis as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/annotations')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [],
          };
        }
        if (url.startsWith('/api/vocabulary')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => [initialItem],
          };
        }
        return { ok: false, status: 404 };
      });

      try {
        const manager = new AnnotationManager(
          'author/post-vocab-secondary-update',
          container as unknown as HTMLElement
        );
        await manager.init();

        expect(vocabList.innerHTML).toContain('Original second sense.');
        expect(vocabList.innerHTML).toContain('Original example.');

        const handleStateChange = (
          manager as unknown as {
            _handleVocabularyStateChange: (items: VocabularyItem[], status: PersistenceStatus) => void;
          }
        )._handleVocabularyStateChange.bind(manager);

        const updatedDefinitionItem = makeVocabItem({
          ...initialItem,
          meanings: [
            {
              partOfSpeech: 'adjective',
              definitions: [
                { definition: 'Understood by few.' },
                { definition: 'Updated second sense.', example: 'Original example.' },
              ],
            },
          ],
        });
        handleStateChange([updatedDefinitionItem], {
          kind: 'confirmed',
          pendingCount: 0,
          message: '',
          canRetry: false,
        });

        expect(vocabList.innerHTML).toContain('Updated second sense.');
        expect(vocabList.innerHTML).not.toContain('Original second sense.');

        const updatedExampleItem = makeVocabItem({
          ...initialItem,
          meanings: [
            {
              partOfSpeech: 'adjective',
              definitions: [
                { definition: 'Understood by few.' },
                { definition: 'Updated second sense.', example: 'Revised example.' },
              ],
            },
          ],
        });
        handleStateChange([updatedExampleItem], {
          kind: 'confirmed',
          pendingCount: 0,
          message: '',
          canRetry: false,
        });

        expect(vocabList.innerHTML).toContain('Revised example.');
        expect(vocabList.innerHTML).not.toContain('Original example.');

        manager.destroy();
      } finally {
        globalDoc.getElementById = originalGetElementById;
      }
    });
  });
});

class FakeInline extends MockElement {
  constructor(tag: string, content: string) {
    super(tag);
    this.appendChild(new MockText(content));
  }
}
