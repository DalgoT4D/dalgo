import { buildFilterPreviewUrl } from '../dashboard-filter-utils';

const column = { schemaName: 'prod', tableName: 'visits', columnName: 'district' };

describe('buildFilterPreviewUrl row access params', () => {
  it('sends the report snapshot in an in-app report, so a public report lists all values', () => {
    const url = buildFilterPreviewUrl({
      ...column,
      filterType: 'value',
      isReportMode: true,
      reportSnapshotId: 42,
    });

    expect(url).toContain('/api/filters/preview/');
    expect(new URL(url!, 'http://x').searchParams.get('snapshot_id')).toBe('42');
  });

  it('never sends the snapshot on a public report link, which has its own route', () => {
    const url = buildFilterPreviewUrl({
      ...column,
      filterType: 'value',
      isReportMode: true,
      isPublicMode: true,
      publicToken: 'tok',
      reportSnapshotId: 42,
    });

    expect(url).toContain('/api/v1/public/reports/tok/filters/preview/');
    expect(new URL(url!, 'http://x').searchParams.get('snapshot_id')).toBeNull();
  });
});
