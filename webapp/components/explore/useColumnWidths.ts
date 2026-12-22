import { useCallback, useState } from 'react';
export function useColumnWidths(initial?: ReadonlyMap<string, number>) {
  const [widths, setWidths] = useState<ReadonlyMap<string, number>>(() => initial ?? new Map());
  const resize = useCallback((key: string, width?: number) => {
    setWidths((current) => {
      const next = new Map(current);
      if (width === undefined) next.delete(key);
      else next.set(key, width);
      return next;
    });
  }, []);
  return { widths, resize };
}
export type ColumnSizing = ReturnType<typeof useColumnWidths>;
