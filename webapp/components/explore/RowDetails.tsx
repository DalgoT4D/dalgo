'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { TableColumn } from '@/types/explore';

interface Props {
  row: number;
  firstRow: number;
  column: number;
  values: unknown[];
  count: number;
  columns: TableColumn[];
  visible: number[];
  onSelect: (row: number, column: number) => void;
}

interface Field {
  index: number;
  label: string;
  type: string;
  value: unknown;
  text: string;
}

const iconStyle = 'size-8 text-teal-700 hover:bg-teal-50 hover:text-teal-900';
const navStyle = 'size-8 border border-slate-200 text-slate-800 hover:bg-teal-50';

function copyText(value: unknown) {
  if (value === null || value === undefined) return 'NULL';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function CopyValue({ field }: { field: Field }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (!feedback) return undefined;
    const timer = setTimeout(() => setFeedback(null), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(field.text);
      setFeedback('copied');
    } catch {
      setFeedback('failed');
    }
  }

  return (
    <>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className={iconStyle}
        onClick={copy}
        data-testid={`row-copy-${field.index}`}
        aria-label={`Copy ${field.label}`}
        title={
          field.value && typeof field.value === 'object'
            ? 'Copy compact JSON'
            : `Copy ${field.label}`
        }
      >
        {feedback === 'copied' ? <Check /> : <Copy />}
      </Button>
      {feedback === 'copied' && (
        <span role="status" className="sr-only">
          Copied
        </span>
      )}
      {feedback === 'failed' && (
        <p role="alert" className="basis-full text-xs text-red-700">
          Copy failed. Select the value to copy it manually.
        </p>
      )}
    </>
  );
}

function Label({ field }: { field: Field }) {
  return (
    <span className="min-w-0 flex-1 text-left [overflow-wrap:anywhere]">
      <span className="block font-semibold text-slate-900">{field.label}</span>
      <span className="block text-xs text-slate-600">{field.type}</span>
    </span>
  );
}

function Value({ field, formatted = false }: { field: Field; formatted?: boolean }) {
  if (field.value === null || field.value === undefined || field.value === '') {
    return (
      <span className="italic text-teal-700">{field.value === '' ? 'Empty string' : 'NULL'}</span>
    );
  }
  return <>{formatted ? JSON.stringify(field.value, null, 2) : field.text}</>;
}

function SelectedField({ field, row }: { field: Field; row: number }) {
  const [formatted, setFormatted] = useState(true);
  const json = typeof field.value === 'object' && field.value !== null;
  return (
    <section
      aria-label={`Selected field ${field.label}`}
      className="flex flex-col gap-3 border-b py-3"
    >
      <div className="flex flex-wrap items-center">
        <Label field={field} />
        <CopyValue field={field} key={row} />
      </div>
      {json && (
        <div
          role="group"
          aria-label="JSON format"
          className="flex w-fit rounded-lg border border-slate-200 p-0.5"
        >
          {['Formatted', 'Compact'].map((label) => (
            <button
              key={label}
              type="button"
              data-testid={`row-${label.toLowerCase()}`}
              aria-pressed={formatted === (label === 'Formatted')}
              onClick={() => setFormatted(label === 'Formatted')}
              className="cursor-pointer rounded-md px-3 py-1 text-xs aria-pressed:bg-teal-100/70 aria-pressed:font-medium aria-pressed:text-teal-900"
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <pre
        key={row}
        tabIndex={0}
        className="font-roboto-mono max-h-56 overflow-auto overscroll-contain rounded-lg bg-teal-50 p-3 text-[13px] leading-5 whitespace-pre-wrap text-teal-950 [overflow-wrap:anywhere]"
      >
        <Value field={field} formatted={json && formatted} />
      </pre>
    </section>
  );
}

export function RowDetails({
  row,
  firstRow,
  column,
  values,
  count,
  columns,
  visible,
  onSelect,
}: Props) {
  const [search, setSearch] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const rowHeading = useRef<HTMLHeadingElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const fields = useMemo(() => {
    const names = new Map<string, number>();
    for (const { name } of columns) names.set(name, (names.get(name) ?? 0) + 1);
    return visible.map((index) => {
      const { name, data_type } = columns[index];
      const label = names.get(name)! > 1 ? `${name} (column ${index + 1})` : name;
      return { index, label, type: data_type, value: values[index], text: copyText(values[index]) };
    });
  }, [visible, columns, values]);
  const term = search.trim().toLowerCase();
  const matches = fields.filter(
    ({ label, text }) =>
      !term || label.toLowerCase().includes(term) || text.toLowerCase().includes(term)
  );
  const selected = matches.find((field) => field.index === column);
  useLayoutEffect(() => {
    // Scope a search to one selected record, including when stepping with the arrows.
    setSearch('');
  }, [row, column]);
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [row, column, term]);
  const clear = () => {
    setSearch('');
    searchInput.current?.focus();
  };
  const move = (next: number) => {
    // At either end the pressed button becomes disabled. Keep keyboard focus
    // inside the inspector so Escape still returns to the active grid cell.
    if (next === firstRow || next === firstRow + count - 1)
      rowHeading.current?.focus({ preventScroll: true });
    onSelect(next, column);
  };

  return (
    <div
      data-ph-mask
      className="ph-no-capture sentry-block flex h-full flex-col px-3 text-sm text-slate-800"
    >
      <div className="flex shrink-0 items-center justify-between border-b py-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={navStyle}
          data-testid="row-previous"
          aria-label="Previous row"
          disabled={row === firstRow}
          onClick={() => move(row - 1)}
        >
          <ChevronLeft />
        </Button>
        <h3
          ref={rowHeading}
          tabIndex={-1}
          className="font-semibold tabular-nums"
          aria-live="polite"
        >
          Row {(row + 1).toLocaleString()}
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={navStyle}
          data-testid="row-next"
          aria-label="Next row"
          disabled={row + 1 >= firstRow + count}
          onClick={() => move(row + 1)}
        >
          <ChevronRight />
        </Button>
      </div>
      <div className="relative mt-2.5 shrink-0" role="search" aria-label="Fields in this row">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 top-2 size-4 text-teal-700"
        />
        <Input
          ref={searchInput}
          className="h-8 border-primary/25 bg-white pl-8 pr-8 text-[13px] shadow-none placeholder:text-slate-500 focus-visible:border-teal-600 focus-visible:ring-2 focus-visible:ring-primary/15 md:text-[13px]"
          value={search}
          data-testid="row-search-input"
          placeholder="Search fields in this row"
          aria-label="Search fields in this row"
          title="Search field names and values in this row"
          autoComplete="off"
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && search) {
              event.preventDefault();
              clear();
            }
          }}
        />
        {search && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(iconStyle, 'absolute right-0 top-0')}
            aria-label="Clear field search"
            data-testid="row-search-clear"
            onClick={clear}
          >
            <X />
          </Button>
        )}
        {term && matches.length > 0 && (
          <p role="status" className="mt-1.5 text-xs text-teal-800">
            {matches.length} of {fields.length} {fields.length === 1 ? 'field' : 'fields'} in this
            row
          </p>
        )}
      </div>
      <div
        ref={panel}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain thin-scrollbar"
      >
        {selected && <SelectedField key={column} field={selected} row={row} />}
        {matches.length === 0 && (
          <p role="status" className="py-4 text-sm">
            No matching fields in this row
          </p>
        )}
        {matches.map(
          (field) =>
            field.index !== column && (
              <div key={field.index} className="flex flex-wrap items-center border-b py-1">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded py-1 text-left text-[13px] hover:bg-teal-50 focus-visible:ring-inset"
                  aria-label={`Inspect ${field.label}`}
                  data-testid={`row-inspect-field-${field.index}`}
                  onClick={() => {
                    panel.current?.focus({ preventScroll: true });
                    onSelect(row, field.index);
                  }}
                >
                  <Label field={field} />
                  <span className="min-w-0 flex-[1.3] truncate">
                    <Value field={field} />
                  </span>
                </button>
                <CopyValue key={row} field={field} />
              </div>
            )
        )}
      </div>
    </div>
  );
}
