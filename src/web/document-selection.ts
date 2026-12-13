import type { Lines } from './document-page.tsx';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const BLOCK_SELECTOR = '[data-line],p,li,h1,h2,h3,h4,h5,h6,blockquote,tr,td,th,pre';

/** 1-based inclusive line range recorded on a rendered Markdown element. */
export function blockRange1Based(element: Element): Lines | null {
  const match = /^(\d+)-(\d+)$/.exec(element.getAttribute('data-line') ?? '');
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** True when a `[data-line]` block has its own visible inline content outside
 *  any nested `[data-line]` elements (e.g. a leaf paragraph, or the outer `<li>`
 *  of a tight nested list, but not a wrapper `<ul>` or `<blockquote>`). */
export function isContentLineBlock(block: Element): boolean {
  if (!block.querySelector('[data-line]')) return true;
  const hasOwn = (parent: Element): boolean => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === TEXT_NODE) {
        if (/\S/.test(child.nodeValue ?? '')) return true;
      } else if (child.nodeType === ELEMENT_NODE) {
        const el = child as Element;
        if (el.hasAttribute('data-line') || el.classList.contains('katex-mathml')) continue;
        if (el.tagName === 'IMG' || hasOwn(el)) return true;
      }
    }
    return false;
  };
  return hasOwn(block);
}

/** True when `block` has its own visible inline content *after* its first nested
 *  `[data-line]` descendant (e.g. a tight `<li>` with a fenced code block
 *  followed by trailing text). */
function hasOwnContentAfterNestedLine(block: Element): boolean {
  let seenNested = false;
  const walk = (parent: Element): boolean => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === TEXT_NODE) {
        if (seenNested && /\S/.test(child.nodeValue ?? '')) return true;
      } else if (child.nodeType === ELEMENT_NODE) {
        const el = child as Element;
        if (el.classList.contains('katex-mathml')) continue;
        if (el.hasAttribute('data-line')) { seenNested = true; continue; }
        if (el.tagName === 'IMG') { if (seenNested) return true; }
        else if (walk(el)) return true;
      }
    }
    return false;
  };
  return walk(block);
}

/** 1-based inclusive line range owned directly by `block` (clamping trailing
 *  lines belonging to nested `[data-line]` children such as a nested `<ul>`,
 *  while keeping the full range when `block` also has inline content after a
 *  nested `[data-line]` child). */
export function ownBlockRange1Based(block: Element): Lines | null {
  const range = blockRange1Based(block);
  if (!range) return null;
  if (hasOwnContentAfterNestedLine(block)) return range;
  let firstChildStart = Infinity;
  for (const child of block.querySelectorAll('[data-line]')) {
    const childRange = blockRange1Based(child);
    if (childRange && childRange[0] < firstChildStart) firstChildStart = childRange[0];
  }
  if (firstChildStart > range[0] && firstChildStart <= range[1]) {
    return [range[0], firstChildStart - 1];
  }
  return range;
}

/** 1-based line range for a specific `node` owned directly by `block`:
 *  distinguishes leading vs trailing inline content around nested `[data-line]`
 *  children (e.g. text before vs after a fenced code block inside a tight `<li>`). */
function nodeOwnRange1Based(block: Element, node: Node | null): Lines | null {
  const range = blockRange1Based(block);
  if (!range) return null;
  const children = Array.from(block.querySelectorAll('[data-line]'));
  if (!children.length) return range;
  let firstChildStart = Infinity;
  let lastChildEnd = -Infinity;
  let beforeFirst = false;
  let afterLast = false;
  for (const child of children) {
    const childRange = blockRange1Based(child);
    if (childRange) {
      if (childRange[0] < firstChildStart) firstChildStart = childRange[0];
      if (childRange[1] > lastChildEnd) lastChildEnd = childRange[1];
    }
  }
  if (node && node !== block && block.contains(node)) {
    let seenNested = false;
    let foundNode = false;
    let seenNestedBeforeNode = false;
    let seenNestedAfterNode = false;
    const walk = (parent: Element) => {
      for (let child = parent.firstChild; child; child = child.nextSibling) {
        if (child === node || (child.nodeType === ELEMENT_NODE && child.contains(node))) {
          foundNode = true;
          if (seenNested) seenNestedBeforeNode = true;
          continue;
        }
        if (child.nodeType === ELEMENT_NODE) {
          const el = child as Element;
          if (el.hasAttribute('data-line')) {
            if (foundNode) seenNestedAfterNode = true;
            seenNested = true;
            continue;
          }
          walk(el);
        }
      }
    };
    walk(block);
    beforeFirst = foundNode && !seenNestedBeforeNode;
    afterLast = foundNode && seenNestedBeforeNode && !seenNestedAfterNode;
  }
  if (beforeFirst && firstChildStart > range[0] && firstChildStart <= range[1]) {
    return [range[0], firstChildStart - 1];
  }
  if (afterLast && lastChildEnd >= range[0] && lastChildEnd < range[1]) {
    return [lastChildEnd + 1, range[1]];
  }
  return ownBlockRange1Based(block);
}

/** 0-based `[start, end)` line span owned directly by `block` (optionally
 *  narrowed to the side of nested `[data-line]` children containing `target`). */
export function ownBlockLines(block: Element, target?: Node | null): Lines | null {
  const range = target ? nodeOwnRange1Based(block, target) : ownBlockRange1Based(block);
  return range ? [range[0] - 1, range[1]] : null;
}

/** Extracts visible selection text from `range`, skipping KaTeX's hidden
 *  `.katex-mathml` accessibility subtree so quotes match `findQuoteRange` and
 *  visible glyphs. */
export function visibleRangeText(range: Range): string {
  if (range.collapsed) return '';
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === TEXT_NODE) {
    const textNode = range.startContainer as Text;
    if (textNode.parentElement?.closest('.katex-mathml')) return '';
    return (textNode.nodeValue ?? '').slice(range.startOffset, range.endOffset).replace(/\s+/g, ' ').trim();
  }
  const ancestor = range.commonAncestorContainer;
  const owner = ancestor.ownerDocument ?? document;
  const walker = owner.createTreeWalker(ancestor, SHOW_ELEMENT | SHOW_TEXT);
  let out = '';
  let lastBlock: Element | null = null;
  let pendingSpace = false;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!range.intersectsNode(current)) continue;
    if (current.nodeType === ELEMENT_NODE) {
      const el = current as Element;
      if (el.tagName === 'BR' && !el.closest('.katex-mathml')) pendingSpace = true;
      continue;
    }
    const textNode = current as Text;
    if (textNode.parentElement?.closest('.katex-mathml')) continue;
    const value = textNode.nodeValue ?? '';
    const start = textNode === range.startContainer ? range.startOffset : 0;
    const end = textNode === range.endContainer ? range.endOffset : value.length;
    if (end <= start) continue;
    const piece = value.slice(start, end);
    const block = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    if (out && (pendingSpace || (lastBlock && block && block !== lastBlock))) out += ' ';
    pendingSpace = false;
    out += piece;
    if (/\S/.test(piece)) lastBlock = block;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** 1-based inclusive line span covered by `range` inside `article`. */
export function selectionLines(article: Element, range: Range): Lines | null {
  const toElement = (node: Node | null) => node?.nodeType === ELEMENT_NODE ? node as Element : node?.parentElement ?? null;
  const startBlock = toElement(range.startContainer)?.closest('[data-line]');
  const endBlock = toElement(range.endContainer)?.closest('[data-line]');
  const a = startBlock && article.contains(startBlock) ? nodeOwnRange1Based(startBlock, range.startContainer) : null;
  const b = endBlock && article.contains(endBlock) ? nodeOwnRange1Based(endBlock, range.endContainer) : null;
  if (a && b) return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
  return a ?? b;
}

/** Content `[data-line]` blocks inside `article` overlapping a 1-based `span`. */
export function matchingLineBlocks(article: Element, span: Lines): Element[] {
  const blocks: Element[] = [];
  for (const block of article.querySelectorAll('[data-line]')) {
    if (!isContentLineBlock(block)) continue;
    const lines = ownBlockRange1Based(block);
    if (lines && lines[0] <= span[1] && lines[1] >= span[0]) blocks.push(block);
  }
  return blocks;
}

/** Content `[data-line]` blocks inside `article` overlapping a 0-based `[start, end)` passage. */
export function passageLineBlocks(article: Element, [start, end]: Lines): Element[] {
  const blocks: Element[] = [];
  for (const block of article.querySelectorAll('[data-line]')) {
    if (!isContentLineBlock(block)) continue;
    const lines = ownBlockLines(block);
    if (lines && lines[0] < end && lines[1] > start) blocks.push(block);
  }
  return blocks;
}

/** Best content `[data-line]` block inside `article` to reveal a 0-based `line`. */
export function revealLineTarget(article: Element, line: number): Element | null {
  let target: Element | null = null;
  let matched = false;
  for (const block of article.querySelectorAll('[data-line]')) {
    if (!isContentLineBlock(block)) continue;
    const span = ownBlockLines(block);
    if (!span) continue;
    if (span[0] <= line && line < span[1]) {
      target = block;
      matched = true;
    } else if (!matched && span[0] <= line) {
      target = block;
    }
  }
  return target;
}

/** Finds a quote inside `blocks` using whitespace-collapsed text matching so
 *  highlights span across inline emphasis, links, code, tables, `<br>` or KaTeX
 *  math without touching the DOM. */
export function findQuoteRange(blocks: Element[], quote: string): Range | null {
  const needle = quote.replace(/\s+/g, ' ').trim();
  if (!needle) return null;
  let flat = '';
  const map: { node: Text; offset: number }[] = [];
  let pendingSpace: { node: Text; offset: number } | null = null;
  for (const block of blocks) {
    const owner = block.ownerDocument ?? document;
    const scopedToLine = block.hasAttribute('data-line');
    const walker = owner.createTreeWalker(block, SHOW_ELEMENT | SHOW_TEXT);
    let lastCell: Element | null = null;
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (current.nodeType === ELEMENT_NODE) {
        const el = current as Element;
        if (el.tagName === 'BR' && !el.closest('.katex-mathml') && (!scopedToLine || el.closest('[data-line]') === block)) {
          if (flat.length && !pendingSpace && map.length) pendingSpace = map.at(-1)!;
        }
        continue;
      }
      const textNode = current as Text;
      // Skip KaTeX's hidden MathML subtree so highlight rects align with visible glyphs.
      if (textNode.parentElement?.closest('.katex-mathml')) continue;
      // Avoid counting text belonging to nested `[data-line]` children twice when
      // both an outer list item and its nested item are in `blocks`.
      if (scopedToLine && textNode.parentElement?.closest('[data-line]') !== block) continue;
      const cell = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? null;
      if (lastCell && cell && cell !== lastCell && flat.length && !pendingSpace && map.length) {
        pendingSpace = map.at(-1)!;
      }
      const value = textNode.nodeValue ?? '';
      let sawNonSpace = false;
      for (let i = 0; i < value.length; i++) {
        if (/\s/.test(value[i])) {
          if (flat.length && !pendingSpace) pendingSpace = { node: textNode, offset: i };
        } else {
          if (pendingSpace) { flat += ' '; map.push(pendingSpace); pendingSpace = null; }
          flat += value[i];
          map.push({ node: textNode, offset: i });
          sawNonSpace = true;
        }
      }
      if (sawNonSpace) lastCell = cell;
    }
    if (flat.length && !pendingSpace && map.length) pendingSpace = map.at(-1)!;
  }
  let at = flat.indexOf(needle);
  if (at < 0) at = flat.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0 || at + needle.length > map.length) return null;
  const start = map[at], end = map[at + needle.length - 1];
  const owner = start.node.ownerDocument ?? document;
  const range = owner.createRange();
  try {
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, Math.min(end.node.length, end.offset + 1));
    return range;
  } catch { return null; }
}
