'use client';

import { useState, type ReactNode } from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import { ArrowDown, ArrowUp, ArrowUpDown, Columns3, ListFilter, Pin, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { useExploreStore, type OpenTable } from '@/stores/exploreStore';
import type { TableColumn } from '@/types/explore';
import { FilterForm, filterLabels, MAX_RULES } from './ColumnFilter';
import { toggleColumnFreeze, toggleColumnVisibility } from './gridColumns';

const iconBtn = 'size-7 text-teal-800 hover:bg-teal-50 disabled:opacity-30';
const selectStyle =
  'h-8 min-w-0 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800 focus-visible:outline-teal-700';
const link = 'text-xs font-medium text-teal-700 hover:underline disabled:opacity-50';
const panel =
  'ph-no-capture sentry-block flex max-h-[min(27rem,var(--radix-popover-content-available-height))] w-80 max-w-[90vw] flex-col gap-3 overflow-auto bg-white p-3 text-sm text-slate-800 data-[state=open]:animate-none data-[state=closed]:animate-none';
const iconButton =
  'h-8 shrink-0 gap-1.5 px-2 text-[13px] text-teal-900 hover:bg-teal-50 data-[state=open]:bg-teal-50';
const label = 'hidden @[690px]:inline';

function Tool({
  name,
  count,
  icon,
  children,
}: {
  name: 'Filters' | 'Sort' | 'Columns';
  count: number;
  icon: ReactNode;
  children: ReactNode;
}) {
  const suffix = count ? ` (${count}${name === 'Columns' ? ' hidden' : ''})` : '';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={name + suffix}
          title={name + suffix}
          data-testid={'toolbar-' + name.toLowerCase()}
          className={cn(iconButton, count > 0 && 'bg-teal-50 text-teal-800')}
        >
          {icon}
          <span className={label}>{name}</span>
          {count > 0 && (
            <span className="text-xs font-semibold tabular-nums">
              {count}
              {name === 'Columns' && <span className="hidden @[810px]:inline"> hidden</span>}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-ph-mask
        className={panel}
        align="end"
        collisionPadding={12}
        aria-label={name}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

function FieldPicker({
  label,
  columns,
  value,
  onPick,
}: {
  label: string;
  columns: TableColumn[];
  value?: string;
  onPick: (name: string) => void;
}) {
  return (
    <select
      className={selectStyle + ' w-full'}
      aria-label={label}
      value={value ?? ''}
      onChange={(event) => onPick(event.target.value)}
    >
      <option value="" disabled>
        {label}…
      </option>
      {columns.map(({ name }) => (
        <option key={name} value={name}>
          {name}
        </option>
      ))}
    </select>
  );
}

function SortPanel({ tab }: { tab: OpenTable }) {
  const update = useExploreStore((state) => state.updateTable);
  const { sorts, columns, key } = tab;
  const remaining = columns.filter((c) => !sorts.some((s) => s.column === c.name));
  return (
    <>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Sort by</h3>
        {!!sorts.length && (
          <button
            className={link}
            data-testid="clear-sort"
            onClick={() => update(key, { sorts: [] })}
          >
            Clear sorts
          </button>
        )}
      </div>
      {sorts.map(({ column, direction }, i) => {
        const asc = direction === 'asc';
        return (
          <div key={column} data-testid={`sort-rule-${i}`} className="flex items-center gap-1">
            <span className="w-4 text-xs font-semibold tabular-nums text-teal-700">{i + 1}</span>
            <span className="flex-1 truncate" title={column}>
              {column}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 bg-teal-50 text-xs text-teal-800"
              aria-label={`${column} ${asc ? 'ascending' : 'descending'}. Change direction`}
              onClick={() =>
                update(key, {
                  sorts: sorts.map((s, j) =>
                    i === j ? { column, direction: asc ? 'desc' : 'asc' } : s
                  ),
                })
              }
            >
              {asc ? <ArrowUp /> : <ArrowDown />}
              {asc ? 'Asc' : 'Desc'}
            </Button>
            {([-1, 1] as const).map((step) => (
              <Button
                key={step}
                variant="ghost"
                size="icon"
                className={iconBtn}
                aria-label={`Move ${column} ${step < 0 ? 'up' : 'down'} in sort order`}
                disabled={i + step < 0 || i + step === sorts.length}
                onClick={() => update(key, { sorts: arrayMove(sorts, i, i + step) })}
              >
                {step < 0 ? <ArrowUp /> : <ArrowDown />}
              </Button>
            ))}
            <Button
              variant="ghost"
              size="icon"
              className={iconBtn}
              aria-label={`Remove sort by ${column}`}
              onClick={() => update(key, { sorts: sorts.filter((_, j) => i !== j) })}
            >
              <X />
            </Button>
          </div>
        );
      })}
      {sorts.length < MAX_RULES && !!remaining.length && (
        <FieldPicker
          label={sorts.length ? 'Then by' : 'Add sort'}
          columns={remaining}
          onPick={(column) => update(key, { sorts: [...sorts, { column, direction: 'asc' }] })}
        />
      )}
      <p className="text-xs text-slate-500">
        The first sort takes priority. Each following sort breaks ties.
      </p>
    </>
  );
}

function FilterPanel({ tab }: { tab: OpenTable }) {
  const update = useExploreStore((state) => state.updateTable);
  const { key, filters, columns, filterMode } = tab;
  const [name, setName] = useState('');
  const column = columns.find((c) => c.name === name);
  return (
    <>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Filters</h3>
        {!!filters.length && (
          <button
            className={link}
            data-testid="clear-filters"
            onClick={() => update(key, { filters: [], filterMode: 'and' })}
          >
            Clear filters
          </button>
        )}
      </div>
      <div
        className="flex shrink-0 gap-1 rounded-md bg-teal-50 p-1"
        role="group"
        aria-label="Combine filters"
      >
        {(['and', 'or'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            data-testid={'match-' + mode}
            className={cn(
              'flex-1 rounded py-1.5 text-xs font-medium text-teal-900',
              mode === filterMode && 'bg-teal-700 text-white'
            )}
            aria-pressed={filterMode === mode}
            onClick={() => update(key, { filterMode: mode })}
          >
            {mode === 'and' ? 'Match all (AND)' : 'Match any (OR)'}
          </button>
        ))}
      </div>
      {filters.map((filter, i) => {
        const title = [filter.column, filterLabels[filter.operator].toLowerCase(), filter.value]
          .join(' ')
          .trim();
        return (
          <div className="flex items-center justify-between gap-2" key={JSON.stringify(filter)}>
            <span className="min-w-0 truncate text-[13px]" title={title}>
              <b>{filter.column}</b> {filterLabels[filter.operator].toLowerCase()} {filter.value}
            </span>
            <Button
              size="icon"
              className={iconBtn}
              variant="ghost"
              data-testid={`clear-filter-${i}`}
              aria-label={'Clear filter ' + title}
              onClick={() => update(key, { filters: filters.filter((_, j) => j !== i) })}
            >
              <X />
            </Button>
          </div>
        );
      })}
      {filters.length < MAX_RULES && !!columns.length && (
        <FieldPicker label="Add filter" columns={columns} value={name} onPick={setName} />
      )}
      {column && (
        <FilterForm key={column.name} tab={tab} column={column} onDone={() => setName('')} />
      )}
    </>
  );
}

export function RowNumbersToggle({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[13px]">
      <input
        type="checkbox"
        className="size-4 accent-teal-700"
        data-testid="row-numbers-toggle"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      Row numbers
    </label>
  );
}

function ColumnsPanel({ tab }: { tab: OpenTable }) {
  const update = useExploreStore((state) => state.updateTable);
  const { key, columns, hidden, frozen } = tab;
  const [q, setQ] = useState('');
  const filtered = columns.filter((col) => col.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Columns</h3>
        <button
          className={link}
          data-testid="show-all-columns"
          disabled={!hidden.length}
          onClick={() => update(key, { hidden: [] })}
        >
          Show all
        </button>
      </div>
      <div className="flex items-center justify-between gap-1">
        <RowNumbersToggle
          checked={tab.rowNumbers}
          onChange={(rowNumbers) => update(key, { rowNumbers })}
        />
        <button
          className={link}
          disabled={!frozen.length}
          onClick={() => update(key, { frozen: [] })}
        >
          Unfreeze all
        </button>
      </div>
      {columns.length > 7 && (
        <Input
          type="search"
          value={q}
          aria-label="Search columns"
          placeholder="Search columns"
          className="h-8 shrink-0 text-sm"
          onChange={(e) => setQ(e.target.value)}
        />
      )}
      <div className="flex min-h-0 flex-col overflow-y-auto border-t pt-1 thin-scrollbar">
        {filtered.map(({ name }) => {
          const shown = !hidden.includes(name);
          const pinned = frozen.includes(name);
          const action = pinned ? 'Unfreeze ' + name : 'Freeze ' + name + ' left';
          return (
            <div
              key={name}
              className="flex items-center justify-between gap-2 rounded px-1 hover:bg-teal-50"
            >
              <label
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1.5 text-[13px]"
                title={name}
              >
                <input
                  type="checkbox"
                  checked={shown}
                  className="size-4 shrink-0 accent-teal-700"
                  aria-label={'Show ' + name}
                  disabled={shown && columns.length - hidden.length <= 1}
                  onChange={() => update(key, toggleColumnVisibility(tab, name))}
                />
                <span className="truncate">{name}</span>
              </label>
              <span title={shown ? action : 'Show ' + name + ' before freezing it'}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={action}
                  aria-pressed={pinned}
                  disabled={!shown}
                  className={cn(
                    'size-7 transition-none disabled:opacity-30',
                    pinned
                      ? 'bg-teal-700 text-white hover:bg-teal-800 hover:text-white'
                      : 'text-slate-500 hover:bg-teal-100 hover:text-teal-900'
                  )}
                  onClick={() => update(key, toggleColumnFreeze(tab, name))}
                >
                  <Pin className={cn('size-3.5', pinned && 'fill-current')} aria-hidden="true" />
                </Button>
              </span>
            </div>
          );
        })}
        {!filtered.length && (
          <span className="py-2 text-xs text-slate-500">No matching columns</span>
        )}
      </div>
    </>
  );
}

export function GridToolbar({ tab }: { tab: OpenTable }) {
  const update = useExploreStore((state) => state.updateTable);
  const active = tab.filters.length + tab.sorts.length > 0;
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <Tool name="Filters" count={tab.filters.length} icon={<ListFilter />}>
        <FilterPanel tab={tab} />
      </Tool>
      <Tool name="Sort" count={tab.sorts.length} icon={<ArrowUpDown />}>
        <SortPanel tab={tab} />
      </Tool>
      <Tool name="Columns" count={tab.hidden.length} icon={<Columns3 />}>
        <ColumnsPanel tab={tab} />
      </Tool>
      {active && (
        <Button
          variant="ghost"
          size="icon"
          className={iconBtn}
          aria-label="Clear all sorts and filters"
          data-testid="clear-all"
          title="Clear all sorts and filters"
          onClick={() => update(tab.key, { filters: [], sorts: [], filterMode: 'and' })}
        >
          <X />
        </Button>
      )}
    </div>
  );
}
