import { describe, expect, it } from 'vitest';
import { BOOK_TITLE_HINT, bookOptionLabel, chapterCount } from './bookLabels';

describe('book wording (D-2, D-3)', () => {
  it('uses the singular for exactly one chapter and the plural otherwise', () => {
    expect(chapterCount(1)).toBe('1 chapter');
    expect(chapterCount(2)).toBe('2 chapters');
    expect(chapterCount(12)).toBe('12 chapters');
    expect(chapterCount(0)).toBe('0 chapters');
  });

  it('labels a book in the picker with its title and chapter count', () => {
    expect(bookOptionLabel('Chapter 1', 1)).toBe('Chapter 1 · 1 chapter');
    expect(bookOptionLabel('Mathematics – Class 4', 3)).toBe('Mathematics – Class 4 · 3 chapters');
  });

  it('keeps the approved Book title hint wording', () => {
    expect(BOOK_TITLE_HINT).toBe('Enter a name that identifies your book, for example, Mathematics – Class 4.');
  });
});
