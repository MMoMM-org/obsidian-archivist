// Selection state for the listbox rows of the Backup Browser and File
// versions views (#137).
//
// Why it exists: both views used to rebuild a whole list on every click just
// to move `aria-selected` from one row to another. With hundreds of rows that
// is a lot of DOM work per click, and it detached the row that keyboard
// navigation had just focused. RowSelection remembers the rendered rows by
// key so a selection change touches only the previous and the new row. The
// selected-row styling hangs off `aria-selected`, so nothing else changes.

export class RowSelection {
  private readonly rows = new Map<string, HTMLElement>();
  private selectedKey: string | null = null;

  /** Key of the selected row, or null when nothing is selected. */
  get selected(): string | null {
    return this.selectedKey;
  }

  /** Forget the rendered rows before the list is rebuilt. Keeps the selection. */
  clearRows(): void {
    this.rows.clear();
  }

  /** Track a newly rendered row and mark it from the current selection. */
  addRow(key: string, row: HTMLElement): void {
    this.rows.set(key, row);
    row.setAttribute('aria-selected', key === this.selectedKey ? 'true' : 'false');
  }

  /**
   * Move the selection to `key` (null clears it). Updates only the
   * previously selected row and the new one. A key without a rendered row
   * is still remembered, so a later render marks it.
   */
  select(key: string | null): void {
    if (key === this.selectedKey) return;
    if (this.selectedKey !== null) {
      this.rows.get(this.selectedKey)?.setAttribute('aria-selected', 'false');
    }
    this.selectedKey = key;
    if (key !== null) {
      this.rows.get(key)?.setAttribute('aria-selected', 'true');
    }
  }
}
