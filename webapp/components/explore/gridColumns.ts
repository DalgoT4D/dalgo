import { arrayMove } from '@dnd-kit/sortable';
import type { OpenTable } from '@/stores/exploreStore';
import type { ExploreSort, TableColumn } from '@/types/explore';

type Layout = Pick<OpenTable, 'order' | 'hidden' | 'frozen'>;

// The header menu and Columns panel both change presentation only. Never move
// a field in the underlying order when pinning it, or leave a hidden pin.
export function toggleColumnFreeze({ frozen, hidden }: Layout, name: string) {
  return {
    frozen:
      frozen.includes(name) || hidden.includes(name)
        ? frozen.filter((field) => field !== name)
        : [...frozen, name],
  };
}

export function toggleColumnVisibility({ frozen, hidden }: Layout, name: string) {
  return hidden.includes(name)
    ? { hidden: hidden.filter((field) => field !== name) }
    : { hidden: [...hidden, name], frozen: frozen.filter((field) => field !== name) };
}

export function orderedNames(columns: TableColumn[], order: string[]) {
  const remaining = new Set(columns.map((c) => c.name));
  return [...order.filter((name) => remaining.delete(name)), ...remaining];
}

// Keep pinned and hidden fields in the underlying order. Removing a pin
// restores its old position, even after other columns have moved.
export function reorder(tab: OpenTable, from: string, to: string) {
  const { frozen, columns, order, hidden } = tab;
  if (frozen.includes(from) !== frozen.includes(to)) return undefined;
  if (frozen.includes(from))
    return { frozen: arrayMove(frozen, frozen.indexOf(from), frozen.indexOf(to)) };
  const names = orderedNames(columns, order);
  const fixed = new Set([...frozen, ...hidden]);
  const movable = names.filter((c) => !fixed.has(c));
  const moved = arrayMove(movable, movable.indexOf(from), movable.indexOf(to));
  let next = 0;
  return { order: names.map((c) => (fixed.has(c) ? c : moved[next++])) };
}

export function cycleSort(sorts: ExploreSort[], column: string): ExploreSort[] {
  const current = sorts.find((s) => s.column === column);
  if (!current) return [...sorts, { column, direction: 'asc' }];
  if (current.direction === 'asc')
    return sorts.map((s) => (s === current ? { column, direction: 'desc' } : s));
  return sorts.filter((s) => s !== current);
}

export function gridColumns(
  columns: TableColumn[],
  layout: Layout | undefined,
  widths: ReadonlyMap<string, number>,
  available: number,
  gutter: number
) {
  const positions = new Map(layout?.order.map((name, i) => [name, i]));
  const pinned = new Map(layout?.frozen.map((name, i) => [name, i]));
  const hidden = new Set(layout?.hidden);
  const items = columns
    .map((column, index) => {
      const name = column.name;
      return {
        column,
        index,
        key: layout ? name : JSON.stringify([index, name]),
        rank: pinned.get(name) ?? Infinity,
        order: positions.get(name) ?? Infinity,
        width: Math.min(320, Math.max(layout ? 155 : 140, name.length * 8 + (layout ? 100 : 30))),
        left: undefined as number | undefined,
        boundary: false,
      };
    })
    .filter((item) => !hidden.has(item.column.name));
  // Sort by position rather than alias to preserve duplicate SQL columns.
  if (layout) items.sort((a, b) => a.rank - b.rank || a.order - b.order || a.index - b.index);
  const extra =
    Math.max(0, available - gutter - items.reduce((sum, item) => sum + item.width, 0)) /
    Math.max(1, items.length);
  let left = gutter;
  for (const item of items) {
    item.width = widths.get(item.key) ?? item.width + extra;
    if (item.rank !== Infinity) {
      item.left = left;
      left += item.width;
    }
  }
  const edge = items.findLast((item) => item.left !== undefined);
  if (edge) edge.boundary = true;
  return items;
}
export type DisplayColumn = ReturnType<typeof gridColumns>[number];
