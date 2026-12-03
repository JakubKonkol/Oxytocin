/** A line of the textarea in its scroll coordinates (0 = the top of its padding box). */
export type CaretLine = { top: number; bottom: number };

export type ScrollBox = { scrollTop: number; clientHeight: number; paddingTop: number; paddingBottom: number };

/**
 * The `scrollTop` that shows the caret's line (with the padding around it, so the last line is not cut by the bottom
 * padding); the current one when the line is already in view.
 */
export function scrollTopToReveal(box: ScrollBox, line: CaretLine): number {
  const bottom = line.bottom + box.paddingBottom;
  if (bottom > box.scrollTop + box.clientHeight) return Math.max(0, bottom - box.clientHeight);
  const top = line.top - box.paddingTop;
  if (top < box.scrollTop) return Math.max(0, top);
  return box.scrollTop;
}

/** Styles that decide where the text of a textarea wraps and how tall its lines are. */
const TEXT_STYLES = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
  'textIndent',
  'textTransform',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
] as const;

const px = (v: string) => Number.parseFloat(v) || 0;

/** Measures the caret's line with a hidden copy of the text before the caret, laid out like the textarea. */
function measureCaretLine(el: HTMLTextAreaElement, style: CSSStyleDeclaration): CaretLine {
  const mirror = document.createElement('div');
  for (const name of TEXT_STYLES) mirror.style[name] = style[name];
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    top: '0',
    left: '-10000px',
    boxSizing: 'content-box',
    border: '0',
    padding: '0',
    // The width the textarea's text wraps at (without its padding and scrollbar).
    width: `${Math.max(0, el.clientWidth - px(style.paddingLeft) - px(style.paddingRight))}px`,
  });
  mirror.textContent = el.value.slice(0, el.selectionEnd);
  const marker = document.createElement('span');
  marker.textContent = '​';
  mirror.append(marker);
  document.body.append(mirror);
  try {
    const lineHeight = px(style.lineHeight) || marker.offsetHeight;
    // An inline box sits in the middle of its line: half of the leading is above it.
    const top = px(style.paddingTop) + marker.offsetTop - (lineHeight - marker.offsetHeight) / 2;
    return { top, bottom: top + lineHeight };
  } finally {
    mirror.remove();
  }
}

/**
 * Scrolls the textarea so the caret's line is in view. Text inserted from script (`execCommand('insertText')`, as
 * list continuation and the formatting toolbar do) does not scroll a textarea the way typing does.
 */
export function revealCaret(el: HTMLTextAreaElement): void {
  if (el.scrollHeight <= el.clientHeight) return;
  const style = getComputedStyle(el);
  const box = {
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    paddingTop: px(style.paddingTop),
    paddingBottom: px(style.paddingBottom),
  };
  const line =
    el.selectionEnd === el.value.length
      ? { top: el.scrollHeight - box.paddingBottom, bottom: el.scrollHeight - box.paddingBottom }
      : measureCaretLine(el, style);
  const next = scrollTopToReveal(box, line);
  if (next !== el.scrollTop) el.scrollTop = next;
}
