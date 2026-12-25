import { resultWindow, type PreviewSnapshot } from '@/stores/exploreCache';
import { useExploreStore } from '@/stores/exploreStore';
import type { ExploreResult } from '@/types/explore';

function page(offset: number, length = 300): ExploreResult {
  return {
    columns: [{ name: 'status', data_type: 'text' }],
    // Repeated values must survive. Row contents are deliberately not unique.
    rows: Array.from({ length }, () => ['duplicate']),
    offset,
    page_size: length,
    previous_cursor: offset ? 'before-' + offset : null,
    next_cursor: 'after-' + (offset + length),
    truncated: false,
  };
}

it('keeps a bounded, contiguous window as the user moves back and forth among duplicate rows', () => {
  const first = 1_000_000;
  const pages = Array.from({ length: 21 }, (_, i) => page(first + i * 300));
  let snapshot = resultWindow(pages[0], 100);
  for (const [index, current] of pages.entries()) {
    if (!index) continue;
    snapshot = resultWindow(current, 100 + index, snapshot);
    expect(snapshot.result.rows).toHaveLength(Math.min(index + 1, 5) * 300);
    expect(snapshot.pages).toHaveLength(Math.min(index + 1, 5));
  }
  expect(snapshot.fetchedAt).toBe(100);
  expect(snapshot.result.offset).toBe(first + 16 * 300);
  expect(snapshot.result.previous_cursor).toBe(pages[16].previous_cursor);
  expect(snapshot.result.next_cursor).toBe(pages[20].next_cursor);
  expect(snapshot.result.rows[0]).toBe(pages[16].rows[0]);
  expect(snapshot.result.rows[1499]).toBe(pages[20].rows[299]);
  for (let index = 15; index >= 0; index--) {
    snapshot = resultWindow(pages[index], 200, snapshot, 'previous');
    expect(snapshot.pages).toHaveLength(5);
    expect(snapshot.result.rows).toHaveLength(1500);
    expect(snapshot.result.rows[0]).toBe(pages[index].rows[0]);
    expect(snapshot.result.rows[1499]).toBe(pages[index + 4].rows[299]);
    expect(snapshot.result.offset).toBe(pages[index].offset);
    expect(snapshot.result.previous_cursor).toBe(pages[index].previous_cursor);
    expect(snapshot.result.next_cursor).toBe(pages[index + 4].next_cursor);
  }
  expect(snapshot.bytes).toBe(
    pages.slice(0, 5).reduce((sum, item) => sum + JSON.stringify(item).length * 2, 0)
  );
});

it('keeps the receipt for a full CSV after the first SQL page is evicted', () => {
  let snapshot = resultWindow(
    { ...page(0, 1000), export_token: 'full-query', truncated: true },
    100
  );
  for (let i = 1; i <= 5; i++) {
    snapshot = resultWindow(page(i * 1000, 1000), 100 + i, snapshot);
  }
  snapshot = resultWindow({ ...page(6000, 4), next_cursor: null }, 200, snapshot);
  expect(snapshot.result.rows).toHaveLength(4004);
  expect(snapshot.result).toMatchObject({
    offset: 2000,
    previous_cursor: 'before-2000',
    next_cursor: null,
    truncated: true,
    export_token: 'full-query',
  });
});

it('enforces the row and byte budgets independently, discarding whole pages only', () => {
  const large = page(0, 3000);
  const next = page(3000, 3000);
  const snapshot = resultWindow(next, 2, resultWindow(large, 1));
  expect(snapshot.pages).toHaveLength(1);
  expect(snapshot.result.rows).toHaveLength(3000);
  expect(snapshot.result.offset).toBe(3000);
  const text = 'x'.repeat(1024 * 1024);
  const wide = (offset: number, count: number) => ({
    ...page(offset, count),
    rows: Array.from({ length: count }, () => [text]),
  });
  const first = resultWindow(wide(0, 4), 1);
  const second = resultWindow(wide(4, 3), 2, first);
  expect(second.pages).toHaveLength(1);
  expect(second.result.offset).toBe(4);
  const oversized = resultWindow(wide(7, 7), 3, second);
  expect(oversized.pages).toHaveLength(1);
  expect(oversized.result.rows).toHaveLength(7);
  expect(oversized.result.offset).toBe(7);
});

it('rejects overlapping, empty or out-of-order continuations instead of misnumbering records', () => {
  const first = resultWindow(page(300), 1);
  expect(() => resultWindow(page(601), 2, first)).toThrow('results changed');
  expect(() => resultWindow({ ...page(600), columns: [] }, 2, first)).toThrow('results changed');
  expect(() => resultWindow(page(600, 0), 2, first)).toThrow('results changed');
  expect(() => resultWindow(page(1), 2, first, 'previous')).toThrow('results changed');
  const partial = resultWindow(page(0, 17), 2, resultWindow(page(17), 1), 'previous');
  expect(partial.result.rows).toHaveLength(317);
  expect(partial.result.offset).toBe(0);
  expect(partial.result.previous_cursor).toBeNull();
});

it('evicts the least recently visited inactive tab, retaining its position and layout', () => {
  const store = useExploreStore.getState;
  store().reset();
  const now = jest.spyOn(Date, 'now');
  try {
    const add = (index: number) => {
      now.mockReturnValue(100 + index);
      store().openTable('test-org', 'demo', 'table' + index);
      const key = store().activeTableKey;
      const snapshot: PreviewSnapshot = {
        ...resultWindow({ ...page(900000), page_token: 'job-' + index }, Date.now()),
        bytes: 12 * 1024 * 1024,
      };
      store().updateTable(key, { preview: snapshot, frozen: ['status'] });
      store().openTables[index].viewport.firstRow = 900003;
    };
    for (let i = 0; i < 4; i++) add(i);
    now.mockReturnValue(104);
    store().focusTab(store().openTables[0].key);
    add(4);
    const tabs = store().openTables;
    expect(tabs[0].preview).toBeDefined();
    expect(tabs[1].preview).toBeUndefined();
    expect(tabs[1]).toMatchObject({
      resumeOffset: 900003,
      resumeJob: { token: 'job-1', fetchedAt: 101 },
      frozen: ['status'],
    });
    expect(tabs[4].preview).toBeDefined();
    expect(tabs.reduce((sum, t) => sum + (t.preview?.bytes ?? 0), 0)).toBe(48 * 1024 * 1024);
    store().updateTable(tabs[1].key, { sorts: [{ column: 'status', direction: 'asc' }] });
    expect(store().openTables[1].resumeOffset).toBeUndefined();
    expect(store().openTables[1].resumeJob).toBeUndefined();
  } finally {
    now.mockRestore();
    store().reset();
  }
});
