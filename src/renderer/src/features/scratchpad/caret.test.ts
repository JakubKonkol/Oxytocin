import { describe, expect, it } from 'vitest';
import { scrollTopToReveal } from './caret';

const box = { scrollTop: 100, clientHeight: 200, paddingTop: 8, paddingBottom: 8 };

describe('scrollTopToReveal', () => {
  it('keeps the scroll position when the caret line is in view', () => {
    expect(scrollTopToReveal(box, { top: 150, bottom: 168 })).toBe(100);
    expect(scrollTopToReveal(box, { top: 108, bottom: 126 })).toBe(100);
    expect(scrollTopToReveal(box, { top: 274, bottom: 292 })).toBe(100);
  });

  it('scrolls down to a line below the view, with the bottom padding', () => {
    // A line added under the last visible one (list continued on Enter).
    expect(scrollTopToReveal(box, { top: 292, bottom: 310 })).toBe(118);
    // The end of the text: scrolled to the very bottom.
    expect(scrollTopToReveal(box, { top: 500, bottom: 500 })).toBe(308);
  });

  it('scrolls up to a line above the view, with the top padding', () => {
    expect(scrollTopToReveal(box, { top: 50, bottom: 68 })).toBe(42);
    expect(scrollTopToReveal(box, { top: 8, bottom: 26 })).toBe(0);
  });
});
