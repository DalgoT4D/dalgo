import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RowInspector, RowInspectorProvider, useRowInspector } from '../RowInspector';

const columns = [
  { name: 'id', data_type: 'bigint' },
  { name: 'id', data_type: 'integer' },
  { name: 'attributes', data_type: 'jsonb' },
  { name: 'notes', data_type: 'text' },
  { name: 'internal', data_type: 'text' },
];
const attributes = { series: 'training', ids: ['9007199254740993', 6], nested: { checked: false } };
const rows = [
  ['9007199254740993', 111, attributes, null, 'not in this view'],
  [2, 222, { series: 'operations' }, '', 'also hidden'],
];
const visible = [3, 2, 1, 0];
type GridProps = Partial<Parameters<typeof useRowInspector>[0]>;

function Grid(props: GridProps) {
  const { select, inspect, selection } = useRowInspector({
    active: true,
    rows,
    columns,
    visible,
    ...props,
  });
  return (
    <>
      <button onClick={(event) => select(0, 2, event.currentTarget)}>Select JSON</button>
      <button onClick={(event) => inspect(0, 2, event.currentTarget)}>Open JSON</button>
      <button onClick={(event) => select(1, 3, event.currentTarget)}>Select notes</button>
      <span data-testid="selected-cell">
        {selection && [selection.row, selection.column].join(',')}
      </span>
    </>
  );
}

function Workspace({ mounted = true, ...props }: GridProps & { mounted?: boolean }) {
  return (
    <RowInspectorProvider>
      <RowInspector>
        <input aria-label="Search tables" />
      </RowInspector>
      {mounted && <Grid {...props} />}
    </RowInspectorProvider>
  );
}

const button = (name: string) => screen.getByRole('button', { name });
const sidebar = () => screen.getByRole('tabpanel', { name: 'Row details' });
const tab = (name: string) => screen.getByRole('tab', { name });

it('keeps the tree mounted, selects without opening, and restores focus on Escape', async () => {
  const user = userEvent.setup();
  render(<Workspace />);
  const tree = screen.getByRole('textbox', { name: 'Search tables' });
  await user.type(tree, 'training');
  await user.click(button('Select JSON'));
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
  await user.click(tab('Row details'));
  expect(tree).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Search tables' })).toBeNull();
  expect(sidebar()).toHaveTextContent('Row 1');
  await user.click(button('Select notes'));
  expect(sidebar()).toHaveTextContent('Row 2');
  expect(sidebar()).toHaveTextContent('Empty string');
  await user.click(button('Previous row'));
  expect(sidebar()).toHaveTextContent('NULL');
  await user.keyboard('{Escape}');
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
  expect(tree).toHaveValue('training');
  expect(button('Select notes')).toHaveFocus();
});

it('can open before selection, respects visible order and copies duplicate SQL aliases by ordinal', async () => {
  const user = userEvent.setup();
  render(<Workspace />);
  await user.click(tab('Row details'));
  expect(sidebar()).toHaveTextContent('Select a cell');
  await user.click(button('Select JSON'));
  expect(sidebar()).not.toHaveTextContent('internal');
  expect(sidebar()).not.toHaveTextContent('not in this view');
  const fields = within(sidebar()).getAllByRole('button', { name: /^Inspect / });
  expect(fields.map((node) => node.getAttribute('aria-label'))).toEqual([
    'Inspect notes',
    'Inspect id (column 2)',
    'Inspect id (column 1)',
  ]);
  await user.click(button('Copy id (column 2)'));
  expect(await navigator.clipboard.readText()).toBe('111');
  await user.click(button('Copy id (column 1)'));
  expect(await navigator.clipboard.readText()).toBe('9007199254740993');
  await user.click(button('Copy notes'));
  expect(await navigator.clipboard.readText()).toBe('NULL');
  await user.click(button('Next row'));
  // user-event's ClipboardItem.getType treats the empty string as missing.
  const copy = jest.spyOn(navigator.clipboard, 'writeText');
  await user.click(button('Copy notes'));
  expect(copy).toHaveBeenCalledWith('');
  copy.mockRestore();
});

it('shows formatted and compact JSON inline with just the copy action', async () => {
  const user = userEvent.setup();
  render(<Workspace />);
  await user.click(button('Open JSON'));
  expect(sidebar().querySelector('pre')?.textContent).toBe(JSON.stringify(attributes, null, 2));
  await user.click(button('Compact'));
  expect(sidebar().querySelector('pre')?.textContent).toBe(JSON.stringify(attributes));
  expect(screen.queryByRole('button', { name: /expand|fullscreen/i })).not.toBeInTheDocument();
  expect(sidebar().querySelector('[data-ph-mask]')).toHaveClass('ph-no-capture', 'sentry-block');
  await user.click(button('Formatted'));
  expect(sidebar().querySelector('pre')?.textContent).toBe(JSON.stringify(attributes, null, 2));
  await user.click(button('Copy attributes'));
  expect(await navigator.clipboard.readText()).toBe(JSON.stringify(attributes));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('searches visible names and values, with a separate Escape for search', async () => {
  const user = userEvent.setup();
  render(<Workspace />);
  await user.click(button('Open JSON'));
  const search = screen.getByRole('textbox', { name: 'Search fields in this row' });
  expect(search).toBeVisible();
  expect(search).not.toHaveFocus();
  expect(within(sidebar()).queryByRole('button', { name: /search/i })).not.toBeInTheDocument();
  await user.type(search, 'not in this view');
  expect(sidebar()).toHaveTextContent('No matching fields');
  await user.clear(search);
  await user.type(search, 'TrAiNing');
  expect(sidebar()).toHaveTextContent('1 of 4 fields in this row');
  expect(sidebar()).toHaveTextContent('attributes');
  expect(sidebar()).not.toHaveTextContent('notes');
  await user.keyboard('{Escape}');
  expect(search).toHaveFocus();
  expect(search).toHaveValue('');
  await user.click(button('Inspect id (column 2)'));
  expect(screen.getByTestId('selected-cell')).toHaveTextContent('0,1');
  expect(sidebar().querySelector('pre')).toHaveTextContent('111');
});

it('scopes matches to a single record, clears on navigation, and restores focus when cleared', async () => {
  const user = userEvent.setup();
  render(<Workspace />);
  await user.click(button('Open JSON'));
  const search = screen.getByRole('textbox', { name: 'Search fields in this row' });
  await user.type(search, 'operations');
  expect(sidebar()).toHaveTextContent('No matching fields in this row');
  expect(sidebar()).toHaveTextContent('Row 1');
  await user.click(button('Next row'));
  expect(search).toHaveValue('');
  expect(sidebar()).toHaveTextContent('Row 2');
  expect(sidebar()).toHaveTextContent('operations');
  await user.type(search, 'notes');
  await user.click(button('Clear field search'));
  expect(search).toHaveFocus();
  expect(search).toHaveValue('');
  await user.keyboard('{Escape}');
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
});

it('follows the selected column across appended batches, stops at loaded rows and restores focus', async () => {
  const user = userEvent.setup();
  const focusCell = jest.fn();
  const page = render(<Workspace rows={rows.slice(0, 1)} focusCell={focusCell} />);
  await user.click(button('Open JSON'));
  expect(button('Previous row')).toBeDisabled();
  expect(button('Next row')).toBeDisabled();
  page.rerender(<Workspace rows={rows} focusCell={focusCell} />);
  await user.click(button('Next row'));
  expect(button('Next row')).toBeDisabled();
  expect(sidebar().querySelector('pre')).toHaveTextContent('operations');
  await user.click(button('Compact'));
  await user.keyboard('{Escape}');
  expect(focusCell).toHaveBeenCalledWith(1, 2);
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
});

it('removes hidden columns immediately and forgets the row on reload, tab change or unmount', async () => {
  const user = userEvent.setup();
  const page = render(<Workspace />);
  await user.click(button('Open JSON'));
  page.rerender(<Workspace visible={[3, 0]} />);
  expect(sidebar()).not.toHaveTextContent('training');
  expect(sidebar()).not.toHaveTextContent('attributes');
  expect(screen.getByTestId('selected-cell')).toHaveTextContent('0,3');
  page.rerender(<Workspace rows={rows.map((row) => [...row])} />);
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
  await user.click(button('Open JSON'));
  page.rerender(<Workspace active={false} />);
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
  page.rerender(<Workspace />);
  await user.click(button('Open JSON'));
  page.rerender(<Workspace mounted={false} />);
  await user.click(tab('Row details'));
  expect(sidebar()).toHaveTextContent('Select a cell');
  expect(sidebar()).not.toHaveTextContent('training');
});

it('handles denied clipboard access and keeps long values in plain text', async () => {
  const user = userEvent.setup();
  const copy = jest
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('denied'));
  const long = '<b>Text only</b>\n' + '⚡'.repeat(2000);
  render(<Workspace rows={[rows[0], [2, 222, {}, long, null]]} />);
  await user.click(button('Open JSON'));
  await user.click(button('Select notes'));
  expect(screen.queryByRole('button', { name: /expand|fullscreen/i })).not.toBeInTheDocument();
  expect(sidebar().querySelector('pre')?.textContent).toEqual(long);
  await user.click(button('Copy notes'));
  expect(copy).toHaveBeenCalledWith(long);
  expect(sidebar().querySelector('b')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('Copy failed');
  copy.mockRestore();
});

it('tracks absolute positions across prepending and trimming, then clears an evicted duplicate row', async () => {
  const user = userEvent.setup();
  const focusCell = jest.fn();
  const page = render(<Workspace rows={rows} offset={1_000_000} focusCell={focusCell} />);
  await user.click(button('Open JSON'));
  expect(sidebar()).toHaveTextContent('Row 1,000,001');
  expect(button('Previous row')).toBeDisabled();
  const duplicate = [...rows[0]];
  page.rerender(<Workspace rows={[duplicate, ...rows]} offset={999_999} focusCell={focusCell} />);
  expect(screen.getByTestId('selected-cell')).toHaveTextContent('1,2');
  expect(sidebar()).toHaveTextContent('Row 1,000,001');
  expect(button('Previous row')).toBeEnabled();
  await user.click(button('Compact'));
  await user.keyboard('{Escape}');
  expect(focusCell).toHaveBeenCalledWith(1, 2);
  await user.click(button('Open JSON'));
  page.rerender(<Workspace rows={rows} offset={1_000_000} focusCell={focusCell} />);
  expect(tab('Tables')).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByTestId('selected-cell')).toBeEmptyDOMElement();
});
