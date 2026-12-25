'use client';

import { ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Props {
  id?: 'preview' | 'sql';
  loadedRange?: { start: number; end: number };
  loading: boolean;
  previous?: () => void;
  next?: () => void;
  goToRow: (row: number) => void;
  filtered?: boolean;
  total?: number;
}

const arrow = 'size-7 text-teal-800 hover:bg-primary/10 disabled:opacity-35';

export function ResultNavigation({
  id = 'preview',
  loadedRange,
  loading,
  previous,
  next,
  goToRow,
  filtered,
  total,
}: Props) {
  if (!loadedRange) return null;
  const { start, end } = loadedRange;
  const description = filtered
    ? 'Row number within filtered results'
    : 'Row number in the current order';
  return (
    <div className="flex items-center gap-1 text-teal-900" role="group" aria-label="Result pages">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={arrow}
        aria-label="Previous page"
        title="Previous page"
        data-testid={`${id}-previous`}
        disabled={loading || !previous}
        onClick={previous}
      >
        <ChevronLeft />
      </Button>
      <span
        data-testid={`${id}-range`}
        className="whitespace-nowrap font-medium tabular-nums"
        title={filtered ? 'Loaded rows in filtered results' : 'Loaded rows'}
      >
        {start.toLocaleString()}–{end.toLocaleString()}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={arrow}
        aria-label="Next page"
        title="Next page"
        data-testid={`${id}-next`}
        disabled={loading || !next}
        onClick={next}
      >
        <ChevronRight />
      </Button>
      <form
        className="flex items-center rounded-md border border-primary/25 bg-white focus-within:ring-1 focus-within:ring-teal-700"
        onSubmit={(event) => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem('row') as HTMLInputElement;
          const text = input.value.trim().replaceAll(',', '');
          const row = Number(text);
          const valid = /^\d+$/.test(text) && Number.isSafeInteger(row) && row > 0;
          if (!valid || (typeof total === 'number' && row > total)) {
            input.setCustomValidity(
              typeof total === 'number'
                ? `Enter a row from 1 to ${total.toLocaleString()}.`
                : 'Enter a positive whole row number.'
            );
            input.reportValidity();
            return;
          }
          goToRow(row);
          input.value = '';
        }}
      >
        <input
          className="h-6 w-24 rounded-l-md px-2 text-xs tabular-nums placeholder:text-teal-800/80 focus:outline-none"
          name="row"
          aria-label="Go to row"
          inputMode="numeric"
          autoComplete="off"
          data-testid={`${id}-go-to-row`}
          title={description}
          placeholder="Go to row"
          disabled={loading}
          required
          onInput={(event) => event.currentTarget.setCustomValidity('')}
        />
        <Button
          type="submit"
          size="icon"
          variant="ghost"
          className="size-6 text-teal-800 hover:bg-primary/10"
          data-testid={`${id}-go`}
          title={description}
          aria-label="Go to row"
          disabled={loading}
        >
          <ArrowRight className="size-3.5" />
        </Button>
      </form>
    </div>
  );
}
