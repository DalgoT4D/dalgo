import { render, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { apiGet, apiPost } from '@/lib/api';
import { ExploreCountCache } from '@/stores/exploreCache';
import { MetricJob } from '../ColumnMetrics';

jest.mock('@/lib/api', () => ({ apiPost: jest.fn(), apiGet: jest.fn() }));
jest.mock('@/constants/explore', () => ({
  ...jest.requireActual('@/constants/explore'),
  POLLING_INITIAL_DELAY: 1,
}));

test('repeated statistics runs release polling results without filling the table cache', async () => {
  const counts = new ExploreCountCache('local');
  const scope = { provider: () => counts };
  const report = jest.fn();
  const result = { count: 20, countNull: 0, countDistinct: 2 };
  jest.mocked(apiGet).mockResolvedValue({ progress: [{ status: 'completed', results: result }] });
  const job = (i: number) => (
    <SWRConfig value={scope}>
      <MetricJob
        key={i}
        name="status"
        schema="public"
        table="orders"
        org="local"
        refresh
        report={report}
      />
    </SWRConfig>
  );
  const view = render(<SWRConfig value={scope} />);
  for (let i = 1; i <= 6; ++i) {
    jest.mocked(apiPost).mockResolvedValueOnce({ task_id: 'task-' + i });
    view.rerender(job(i));
    await waitFor(() => expect(report).toHaveBeenCalledTimes(i));
    expect(report).toHaveBeenLastCalledWith('status', result);
    expect(apiGet).toHaveBeenLastCalledWith(
      '/api/tasks/task-' + i + '?hashkey=data-insights',
      expect.objectContaining({ expectedOrg: 'local' })
    );
    expect(counts.size).toBe(0);
  }
  view.unmount();
});
