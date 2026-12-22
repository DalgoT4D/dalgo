'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { TranslatedDataType as Kind } from '@/constants/explore';
import type {
  BooleanStats,
  DatetimeStats,
  MetricsRequest,
  NumericStats,
  SchemaField,
  StringStats,
  TableColumnWithType,
  TableStructure,
} from '@/types/explore';
import { MetricJob, type Metrics, type TableSource } from './ColumnMetrics';

function format(value?: string | number | null) {
  return typeof value === 'number'
    ? value.toLocaleString(undefined, { maximumFractionDigits: 20 })
    : (value ?? '—');
}

function percent(count: number, total: number) {
  return total ? ((count / total) * 100).toFixed(1) + '%' : '—';
}

export function columnSummary(type: TableColumnWithType['translated_type'], metrics: Metrics) {
  if (metrics.count === 0) return 'No rows';
  if (metrics.countNull === metrics.count) return 'All values are null';
  if (type === Kind.BOOLEAN) {
    const { countTrue, countFalse } = metrics as BooleanStats;
    return format(countTrue) + ' true · ' + format(countFalse) + ' false';
  }
  if (type === Kind.JSON || !('minVal' in metrics)) {
    return format(metrics.count - metrics.countNull) + ' non-null';
  }
  const { minVal, maxVal } = metrics;
  if (type === Kind.DATETIME) {
    const first = String(minVal).slice(0, 10);
    const last = String(maxVal).slice(0, 10);
    return first === last ? first : first + ' – ' + last;
  }
  const bounds = minVal === maxVal ? format(minVal) : format(minVal) + ' – ' + format(maxVal);
  if (type === Kind.STRING) {
    const distinct = metrics.countDistinct;
    if (distinct === metrics.count - metrics.countNull && distinct > 1) {
      return metrics.countNull ? 'All non-null values distinct' : 'All values distinct';
    }
    const top = (metrics as StringStats).charts?.[0]?.data ?? [];
    if (distinct && distinct <= 12 && top.length && top[0].count > 1) {
      const first = top.slice(0, 2).map(({ category }) => category || '(empty string)');
      return first.join(', ') + (distinct > first.length ? ' +' + (distinct - first.length) : '');
    }
    return bounds + (minVal === 1 && maxVal === 1 ? ' character' : ' characters');
  }
  return bounds;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 justify-between gap-4 py-0.5">
      <dt className="shrink-0 text-slate-600">{label}</dt>
      <dd className="min-w-0 text-right font-medium [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Frequency({ label, count, total }: { label: string; count: number; total: number }) {
  return (
    <li className="flex items-baseline gap-2 py-0.5">
      <span className="mr-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{label}</span>
      <span className="font-medium">{format(count)}</span>
      <span className="min-w-14 text-right text-teal-800">{percent(count, total)}</span>
    </li>
  );
}

type DateFilter = NonNullable<MetricsRequest['filter']>;
const datePage = { range: 'year', offset: 0, limit: 10 } as const;
const pageButton = 'rounded text-teal-800 hover:bg-primary/10 disabled:opacity-30';
const title = 'mb-1 font-semibold text-teal-900';

function DateCounts({
  name,
  data,
  total,
  source,
}: {
  name: string;
  data: DatetimeStats;
  total: number;
  source: TableSource;
}) {
  const [filter, setFilter] = useState<DateFilter>(datePage);
  const [result, setResult] = useState<DatetimeStats | null | undefined>(data);
  const report = useCallback((_: string, next: Metrics | null) => {
    setResult(next as DatetimeStats | null);
  }, []);
  function change(range: DateFilter['range'], offset = 0) {
    setFilter({ ...datePage, range, offset });
    setResult(range === 'year' && offset === 0 ? data : undefined);
  }
  const values = result?.charts?.[0]?.data ?? [];
  const { range, limit, offset } = filter;
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <label className="mr-auto font-semibold text-teal-900">
          Rows by{' '}
          <select
            aria-label="Group dates by"
            className="rounded border border-primary/25 bg-white px-1 py-0.5 font-medium"
            value={range}
            onChange={(e) => change(e.target.value as DateFilter['range'])}
          >
            <option value="year">Year</option>
            <option value="month">Month</option>
            <option value="day">Day</option>
          </select>
        </label>
        <button
          type="button"
          aria-label="Newer dates"
          className={pageButton}
          disabled={!offset || result === undefined}
          onClick={() => change(range, offset - limit)}
        >
          <ChevronLeft className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Older dates"
          className={pageButton}
          disabled={values.length < limit}
          onClick={() => change(range, offset + limit)}
        >
          <ChevronRight className="size-4" />
        </button>
      </div>
      {result === undefined ? (
        <>
          <MetricJob
            key={range + offset}
            {...source}
            name={name}
            refresh
            filter={filter}
            report={report}
          />
          <span role="status">Loading dates…</span>
        </>
      ) : result === null ? (
        <button
          type="button"
          className="text-teal-800 underline"
          onClick={() => change(range, offset)}
        >
          Retry date counts
        </button>
      ) : values.length === 0 ? (
        'No earlier dates'
      ) : (
        <ul>
          {values.map(({ year, month, day, frequency }) => {
            const label = [year, month, day]
              .filter((v) => typeof v === 'number')
              .map((v) => String(v).padStart(2, '0'))
              .join('-');
            return <Frequency key={label} label={label} count={frequency} total={total} />;
          })}
        </ul>
      )}
    </div>
  );
}

function FieldTree({ fields }: { fields: SchemaField[] }) {
  return (
    <ul className="border-l border-primary/20 pl-3">
      {fields.map((field) => (
        <li key={field.name} className="py-0.5 [overflow-wrap:anywhere]">
          <span className="font-mono">{field.name}</span> · {field.data_type}
          {field.nullable === false ? ' · required' : ''}
          {field.fields && <FieldTree fields={field.fields} />}
        </li>
      ))}
    </ul>
  );
}

export function ColumnDetails({
  source,
  structure,
  column,
  metrics,
}: {
  source: TableSource;
  structure: TableStructure;
  column: TableColumnWithType;
  metrics?: Metrics | null;
}) {
  const { name, data_type } = column;
  const primary = structure.primary_key;
  const unique = structure.unique_keys?.filter((key) => key.includes(name));
  const references = structure.foreign_keys?.filter((key) => key.columns.includes(name));
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,215px),1fr))] gap-x-8 gap-y-3 px-5 py-3 text-[13px] leading-5 tabular-nums">
      <div>
        <h4 className={title + ' [overflow-wrap:anywhere]'}>{name}</h4>
        <dl>
          <Fact label="Type">{data_type || '—'}</Fact>
          {typeof column.nullable === 'boolean' && (
            <Fact label="Allows nulls">{column.nullable ? 'Yes' : 'No'}</Fact>
          )}
          {typeof column.has_default === 'boolean' && (
            <Fact label="Default">{column.has_default ? 'Defined' : 'None'}</Fact>
          )}
          {primary?.includes(name) && <Fact label="Primary key">{primary.join(', ')}</Fact>}
          {unique?.map((key) => (
            <Fact key={JSON.stringify(key)} label="Unique key">
              {key.join(', ')}
            </Fact>
          ))}
          {references?.map((key) => (
            <Fact key={JSON.stringify(key)} label="References">
              {key.columns.join(', ')} → {key.referenced_schema}.{key.referenced_table} (
              {key.referenced_columns.join(', ')})
            </Fact>
          ))}
          {metrics && (
            <Fact label="Nulls">
              {format(metrics.countNull)} · {percent(metrics.countNull, metrics.count)}
            </Fact>
          )}
          {metrics && <Fact label="Distinct values">{format(metrics.countDistinct)}</Fact>}
        </dl>
      </div>
      {column.fields && (
        <div>
          <h4 className={title}>Nested fields</h4>
          <FieldTree fields={column.fields} />
        </div>
      )}
      {metrics && metrics.count > metrics.countNull && (
        <ProfileFacts source={source} column={column} metrics={metrics} />
      )}
    </div>
  );
}

function ProfileFacts({
  source,
  column,
  metrics,
}: {
  source: TableSource;
  column: TableColumnWithType;
  metrics: Metrics;
}) {
  const { name, translated_type: type } = column;
  if (type === Kind.BOOLEAN) {
    const { countTrue, countFalse } = metrics as BooleanStats;
    return (
      <div>
        <h4 className={title}>Share of rows</h4>
        <ul>
          <Frequency label="True" count={countTrue} total={metrics.count} />
          <Frequency label="False" count={countFalse} total={metrics.count} />
          {metrics.countNull > 0 && (
            <Frequency label="Null" count={metrics.countNull} total={metrics.count} />
          )}
        </ul>
      </div>
    );
  }
  if (type === Kind.DATETIME) {
    const dates = metrics as DatetimeStats;
    return (
      <>
        <div>
          <h4 className={title}>Date range</h4>
          <dl>
            <Fact label="Earliest">{dates.minVal}</Fact>
            <Fact label="Latest">{dates.maxVal}</Fact>
          </dl>
        </div>
        <DateCounts source={source} name={name} data={dates} total={metrics.count} />
      </>
    );
  }
  if (type !== Kind.STRING && type !== Kind.NUMERIC) return null;

  const numeric = metrics as NumericStats;
  const modes = Array.from(new Set([numeric.mode, ...(numeric.other_modes ?? [])])).filter(
    (v) => typeof v === 'number'
  );
  return (
    <>
      <div>
        <h4 className={title}>{type === Kind.STRING ? 'Length in characters' : 'Values'}</h4>
        <dl>
          <Fact label="Minimum">{format(numeric.minVal)}</Fact>
          <Fact label="Maximum">{format(numeric.maxVal)}</Fact>
          <Fact label="Mean">{format(numeric.mean)}</Fact>
          <Fact label="Median">{format(numeric.median)}</Fact>
          <Fact label={modes.length > 1 ? 'Modes' : 'Mode'}>
            {modes.map(format).join(', ') || 'None'}
          </Fact>
        </dl>
      </div>
      {type === Kind.STRING && (
        <CommonValues data={metrics as StringStats} separateRemainder={!!source.org} />
      )}
    </>
  );
}

// Two long values can have the same shortened label. Show them as separate
// categories while keeping their counts tied to the complete database values.
function categoryLabels(values: StringStats['charts'][number]['data']) {
  const seen = new Map<string, number>();
  return values.map(({ category, count }) => {
    const occurrence = (seen.get(category) ?? 0) + 1;
    seen.set(category, occurrence);
    const label = occurrence > 1 ? `${category} (${occurrence})` : category;
    return { label, count };
  });
}

function CommonValues({
  data,
  separateRemainder,
}: {
  data: StringStats;
  separateRemainder: boolean;
}) {
  const top = data.charts?.[0]?.data ?? [];
  const remaining = data.count - data.countNull - top.reduce((sum, item) => sum + item.count, 0);
  if (data.countDistinct === data.count - data.countNull && data.countDistinct > 1) {
    return (
      <div>
        <h4 className={title}>Most common values</h4>Each non-null value occurs once.
      </div>
    );
  }
  return (
    <div>
      <h4 className={title}>Most common values</h4>
      <ul>
        {categoryLabels(top).map(({ label, count }) => (
          <Frequency
            key={label}
            label={label === '' ? '(empty string)' : label}
            count={count}
            total={data.count}
          />
        ))}
        {separateRemainder && remaining > 0 && (
          <Frequency label="Remaining values" count={remaining} total={data.count} />
        )}
        {separateRemainder && data.countNull > 0 && (
          <Frequency label="Null" count={data.countNull} total={data.count} />
        )}
      </ul>
    </div>
  );
}
