'use client';

import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { ExploreResult } from '@/types/explore';
import { RowDetails } from './RowDetails';

interface Grid extends Pick<ExploreResult, 'rows' | 'columns'> {
  active: boolean;
  offset?: number;
  /** Visible source ordinals in display order. SQL can repeat column names. */
  visible: number[];
  focusCell?: (row: number, column: number) => void;
}

interface Inspection extends Pick<Grid, 'rows' | 'columns' | 'visible'> {
  owner: string;
  offset: number;
  cell: { row: number; column: number };
  restoreFocus: (row: number, column: number) => void;
}

type InspectorState = { open: boolean; inspection: Inspection | null };
const initial: InspectorState = { open: false, inspection: null };
const InspectorContext = createContext<{
  state: InspectorState;
  setState: Dispatch<SetStateAction<InspectorState>>;
}>({ state: initial, setState: () => undefined });

export function RowInspectorProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initial);
  return (
    <InspectorContext.Provider value={{ state, setState }}>{children}</InspectorContext.Provider>
  );
}

/** All tabs stay mounted. Only the selected grid can drive the shared sidebar. */
export function useRowInspector(grid: Grid) {
  const owner = useId();
  const { state, setState } = useContext(InspectorContext);
  const inspection = state.inspection?.owner === owner ? state.inspection : null;
  const latest = useRef(grid);
  const offset = grid.offset ?? 0;
  const localRow = inspection ? inspection.cell.row - offset : -1;
  // A serial number is not a key. Only retain an inspection while that exact
  // row object remains in the window, even when identical rows repeat.
  const retained =
    inspection && grid.rows[localRow] === inspection.rows[inspection.cell.row - inspection.offset];

  useLayoutEffect(() => {
    latest.current = grid;
    if (!inspection) return;
    const { rows, columns, visible, active } = grid;
    const { cell } = inspection;
    if (!active || !visible.length || !retained) {
      setState(initial);
      return;
    }
    if (
      rows !== inspection.rows ||
      offset !== inspection.offset ||
      columns !== inspection.columns ||
      visible.length !== inspection.visible.length ||
      visible.some((index, i) => index !== inspection.visible[i])
    ) {
      const nextCell = visible.includes(cell.column) ? cell : { ...cell, column: visible[0] };
      setState((previous) => ({
        ...previous,
        inspection: { ...inspection, rows, columns, visible, offset, cell: nextCell },
      }));
    }
  }, [grid, inspection, setState, offset, retained]);

  useLayoutEffect(
    () => () => setState((previous) => (previous.inspection?.owner === owner ? initial : previous)),
    [owner, setState]
  );

  const choose = useCallback(
    (open: boolean, row: number, column: number, trigger?: HTMLElement | null) => {
      const { rows, columns, visible, active, offset = 0 } = latest.current;
      if (!active || !rows[row] || !visible.includes(column)) return;
      const restoreFocus = (r: number, c: number) => {
        if (latest.current.focusCell) latest.current.focusCell(r - (latest.current.offset ?? 0), c);
        else if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      };
      setState((previous) => ({
        open: open || previous.open,
        inspection: {
          owner,
          rows,
          columns,
          visible,
          offset,
          cell: { row: offset + row, column },
          restoreFocus,
        },
      }));
    },
    [owner, setState]
  );
  const select = useCallback(
    (row: number, column: number, trigger?: HTMLElement | null) =>
      choose(false, row, column, trigger),
    [choose]
  );
  const inspect = useCallback(
    (row: number, column: number, trigger?: HTMLElement | null) =>
      choose(true, row, column, trigger),
    [choose]
  );
  const close = useCallback(() => setState(initial), [setState]);
  return {
    selection: grid.active && retained ? { row: localRow, column: inspection.cell.column } : null,
    open: grid.active && state.open,
    select,
    inspect,
    close,
  };
}

const tabStyle =
  'h-7 text-[13px] text-slate-800 data-[state=active]:bg-teal-100/70 data-[state=active]:font-semibold data-[state=active]:text-teal-800 data-[state=active]:shadow-none';

export function RowInspector({ children }: { children: ReactNode }) {
  const {
    state: { open, inspection },
    setState,
  } = useContext(InspectorContext);
  const tables = useRef<HTMLButtonElement>(null);
  return (
    <Tabs
      value={open ? 'details' : 'tables'}
      onValueChange={(value) =>
        setState((previous) => ({ ...previous, open: value === 'details' }))
      }
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        setState(initial);
        if (inspection) inspection.restoreFocus(inspection.cell.row, inspection.cell.column);
        else tables.current?.focus();
      }}
      className="min-h-0 flex-1 gap-0"
    >
      <TabsList
        aria-label="Explore sidebar"
        className="mx-3 mt-2 h-9 w-auto shrink-0 border border-slate-200 bg-white shadow-xs"
      >
        <TabsTrigger ref={tables} value="tables" className={tabStyle} data-testid="row-tables-tab">
          Tables
        </TabsTrigger>
        <TabsTrigger value="details" className={tabStyle} data-testid="row-details-tab">
          Row details
        </TabsTrigger>
      </TabsList>
      <div className="relative min-h-0 flex-1">
        {/* Keep the tree measured to preserve scroll and expansion in react-arborist. */}
        <TabsContent
          value="tables"
          forceMount
          inert={open}
          aria-hidden={open}
          className="absolute inset-0 data-[state=inactive]:invisible data-[state=inactive]:opacity-0"
        >
          {children}
        </TabsContent>
        <TabsContent
          value="details"
          className="absolute inset-0 bg-white"
          data-testid="row-details-panel"
        >
          {inspection ? (
            <RowDetails
              row={inspection.cell.row}
              column={inspection.cell.column}
              values={inspection.rows[inspection.cell.row - inspection.offset]}
              firstRow={inspection.offset}
              count={inspection.rows.length}
              columns={inspection.columns}
              visible={inspection.visible}
              onSelect={(row, column) =>
                setState({
                  open: true,
                  inspection: { ...inspection, cell: { row, column } },
                })
              }
            />
          ) : (
            <p className="p-5 text-center text-sm text-slate-600" role="status">
              Select a cell in Data or SQL results to inspect its row.
            </p>
          )}
        </TabsContent>
      </div>
    </Tabs>
  );
}
