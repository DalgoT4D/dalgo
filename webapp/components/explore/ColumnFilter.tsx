'use client';

import { useState } from 'react';
import { ArrowLeft, ChevronDown, EyeOff, ListFilter, Pin, PinOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { ExploreFilter, FilterOperator, TableColumn } from '@/types/explore';
import { useExploreStore, type OpenTable } from '@/stores/exploreStore';
import { cn } from '@/lib/utils';
import { toggleColumnFreeze, toggleColumnVisibility } from './gridColumns';

export const filterLabels: Record<FilterOperator, string> = {
  eq: 'Equals',
  ne: 'Does not equal',
  contains: 'Contains',
  gt: 'Greater than',
  gte: 'At least',
  lt: 'Less than',
  lte: 'At most',
  is_null: 'Is null',
  is_not_null: 'Is not null',
};

export const MAX_RULES = 30;

export function FilterForm({
  column,
  tab,
  onDone,
}: {
  column: TableColumn;
  tab: OpenTable;
  onDone: () => void;
}) {
  const update = useExploreStore((state) => state.updateTable);
  const [operator, setOperator] = useState<FilterOperator>('eq');
  const [value, setValue] = useState('');
  const boolean = /^bool(ean)?$/i.test(column.data_type);
  const numeric =
    /^(smallint|integer|bigint|int\d*|float\d*|numeric|decimal|real|double|bignumeric)/i.test(
      column.data_type
    );
  const date = /^date$/i.test(column.data_type);
  const unary = operator === 'is_null' || operator === 'is_not_null';
  const operators = (Object.keys(filterLabels) as FilterOperator[]).filter((op) => {
    if (boolean) return ['eq', 'ne', 'is_null', 'is_not_null'].includes(op);
    return op !== 'contains' || !(numeric || date || /^time/i.test(column.data_type));
  });
  const rule: ExploreFilter = { column: column.name, operator, ...(unary ? {} : { value }) };
  const duplicate = tab.filters.some(
    (f) => f.column === rule.column && f.operator === operator && f.value === rule.value
  );
  const limit = tab.filters.length >= MAX_RULES;
  const canAdd = !limit && !duplicate && (unary || !!value);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canAdd) return;
        update(tab.key, { filters: [...tab.filters, rule] });
        onDone();
      }}
    >
      <Select value={operator} onValueChange={(op) => setOperator(op as FilterOperator)}>
        <SelectTrigger
          aria-label="Filter condition"
          data-testid="filter-operator"
          className="w-full"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {operators.map((op) => (
            <SelectItem key={op} value={op}>
              {filterLabels[op]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!unary &&
        (boolean ? (
          <Select value={value} onValueChange={setValue} required>
            <SelectTrigger
              autoFocus
              aria-label="Filter value"
              className="w-full"
              data-testid="filter-value"
            >
              <SelectValue placeholder="Choose a value" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="true">True</SelectItem>
              <SelectItem value="false">False</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <Input
            autoFocus
            aria-label="Filter value"
            data-testid="filter-value"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            type={date ? 'date' : numeric ? 'number' : 'text'}
            step={numeric ? 'any' : undefined}
            required
            maxLength={2000}
            placeholder={
              /^timestamp/i.test(column.data_type) ? 'YYYY-MM-DD HH:MM:SS' : 'Enter a value'
            }
          />
        ))}
      {(limit || duplicate) && (
        <p className="text-xs text-muted-foreground" role="status">
          {limit ? 'Remove a filter before adding another.' : 'This filter is already active.'}
        </p>
      )}
      <Button
        size="sm"
        type="submit"
        variant="primary"
        disabled={!canAdd}
        data-testid="apply-filter"
      >
        Apply filter
      </Button>
    </form>
  );
}

const item =
  'w-full justify-start gap-2 text-[13px] font-normal text-slate-800 hover:bg-teal-50 hover:text-teal-900';

export function ColumnMenu({
  column,
  tab,
  lastVisible,
}: {
  column: TableColumn;
  tab: OpenTable;
  lastVisible: boolean;
}) {
  const update = useExploreStore((state) => state.updateTable);
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const name = column.name;
  const pinned = tab.frozen.includes(name);
  const filtered = tab.filters.some((rule) => rule.column === name);
  const TriggerIcon = filtered ? ListFilter : pinned ? Pin : ChevronDown;
  return (
    <Popover
      open={open}
      onOpenChange={(show) => {
        setOpen(show);
        if (show) setFiltering(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          data-testid={`column-menu-${name}`}
          aria-label={`Column options for ${name}`}
          title={`Column options for ${name}`}
          className={cn(
            'size-6 text-teal-700 hover:bg-primary/15 hover:text-teal-900',
            filtered && 'bg-teal-700 text-white'
          )}
        >
          <TriggerIcon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      {/* Unmount immediately. Moving a header during its exit animation can
          otherwise refocus the old menu and dismiss the Columns panel. */}
      {open && (
        <PopoverContent
          data-ph-mask
          align="end"
          aria-label={`${name} column options`}
          className={cn(
            'ph-no-capture sentry-block max-h-[var(--radix-popover-content-available-height)] overflow-auto bg-white data-[state=open]:animate-none data-[state=closed]:animate-none',
            filtering ? 'w-64 p-3' : 'w-48 p-1'
          )}
        >
          {filtering ? (
            <>
              <div className="mb-3 flex items-center gap-1">
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label="Back to column options"
                  onClick={() => setFiltering(false)}
                >
                  <ArrowLeft />
                </Button>
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold" title={name}>
                    {name}
                  </div>
                  <div className="text-xs text-muted-foreground">{column.data_type}</div>
                </div>
              </div>
              <FilterForm tab={tab} column={column} onDone={() => setOpen(false)} />
            </>
          ) : (
            <div
              onKeyDown={(event) => {
                if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                const buttons = Array.from(
                  event.currentTarget.querySelectorAll('button:enabled')
                ) as HTMLButtonElement[];
                const offset = event.key === 'ArrowUp' ? -1 : 1;
                buttons[
                  (buttons.indexOf(event.target as HTMLButtonElement) + offset + buttons.length) %
                    buttons.length
                ]?.focus();
              }}
            >
              <Button
                autoFocus
                size="sm"
                variant="ghost"
                className={item}
                data-testid={`filter-${name}`}
                onClick={() => setFiltering(true)}
              >
                <ListFilter /> Filter
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className={item}
                data-testid={`freeze-${name}`}
                onClick={() => {
                  update(tab.key, toggleColumnFreeze(tab, name));
                  setOpen(false);
                }}
              >
                {pinned ? <PinOff /> : <Pin />}
                {pinned ? 'Unfreeze' : 'Freeze left'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className={item}
                data-testid={`hide-${name}`}
                disabled={lastVisible}
                title={lastVisible ? 'Keep at least one column visible' : undefined}
                onClick={() => {
                  update(tab.key, toggleColumnVisibility(tab, name));
                  setOpen(false);
                }}
              >
                <EyeOff />
                Hide column
              </Button>
            </div>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}
