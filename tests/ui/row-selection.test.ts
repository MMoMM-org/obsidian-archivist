import { describe, expect, it } from 'vitest';
import { makeMockEl, type MockEl } from '../fixtures/obsidian-mock';
import { RowSelection } from '../../src/ui/rowSelection';

function rows(n: number): MockEl[] {
  return Array.from({ length: n }, () => makeMockEl('div'));
}

const el = (row: MockEl): HTMLElement => row as unknown as HTMLElement;

describe('RowSelection', () => {
  it('marks a row from the current selection when it is added', () => {
    const sel = new RowSelection();
    sel.select('b');
    const [a, b] = rows(2);
    sel.addRow('a', el(a));
    sel.addRow('b', el(b));
    expect(a.attrs['aria-selected']).toBe('false');
    expect(b.attrs['aria-selected']).toBe('true');
  });

  it('moves aria-selected from the old row to the new one', () => {
    const sel = new RowSelection();
    const [a, b, c] = rows(3);
    sel.addRow('a', el(a));
    sel.addRow('b', el(b));
    sel.addRow('c', el(c));
    sel.select('a');
    sel.select('c');
    expect([a, b, c].map((r) => r.attrs['aria-selected'])).toEqual(['false', 'false', 'true']);
    expect(sel.selected).toBe('c');
  });

  it('clears the selection with null', () => {
    const sel = new RowSelection();
    const [a] = rows(1);
    sel.addRow('a', el(a));
    sel.select('a');
    sel.select(null);
    expect(a.attrs['aria-selected']).toBe('false');
    expect(sel.selected).toBeNull();
  });

  it('keeps the selection across clearRows and marks the re-rendered row', () => {
    const sel = new RowSelection();
    sel.addRow('a', el(rows(1)[0]));
    sel.select('a');
    sel.clearRows();
    const [fresh] = rows(1);
    sel.addRow('a', el(fresh));
    expect(fresh.attrs['aria-selected']).toBe('true');
  });

  it('does not touch rows forgotten by clearRows', () => {
    const sel = new RowSelection();
    const [old] = rows(1);
    sel.addRow('a', el(old));
    sel.select('a');
    sel.clearRows();
    sel.select(null);
    expect(old.attrs['aria-selected']).toBe('true');
  });
});
