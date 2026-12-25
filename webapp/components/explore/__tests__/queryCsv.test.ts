import { apiPost } from '@/lib/api';
import type { ExploreResult } from '@/types/explore';
import { completeResultsCsv, downloadQueryCsv } from '../queryCsv';

const columns = [
  { name: 'label', data_type: 'text' },
  { name: 'label', data_type: 'text' },
  { name: 'missing', data_type: 'text' },
  { name: 'attributes', data_type: 'jsonb' },
];
const result: ExploreResult = {
  columns,
  rows: [],
  truncated: false,
  offset: 0,
  page_size: 1000,
  previous_cursor: null,
  next_cursor: null,
};

describe('complete result CSV', () => {
  it('quotes punctuation and nested values, preserving duplicate headers and Unicode', () => {
    const rows = [['Málaga, West', 'First "quote"\nNext', null, { name: 'नमस्ते' }]];
    expect(completeResultsCsv({ ...result, rows })).toBe(
      'label,label,missing,attributes\r\n' +
        '"Málaga, West","First ""quote""\nNext",,"{""name"":""नमस्ते""}"\r\n'
    );
  });

  it('writes the header for empty results', () => {
    expect(completeResultsCsv(result)).toBe('label,label,missing,attributes\r\n');
  });

  it('quotes spreadsheet-like text and labels while keeping signed numeric values exact', () => {
    const fields = [
      { name: '=total', data_type: 'numeric(25,4)' },
      { name: 'id', data_type: 'INT64' },
      { name: 'label', data_type: 'text' },
    ];
    const rows = [
      ['-12345678901234567890.0123', '-9007199254740993', ' -22'],
      [12, -3, '+label'],
      [0, 1, '=total'],
      [null, 2, '\tname'],
      [3, 4, '@label'],
    ];
    expect(completeResultsCsv({ ...result, columns: fields, rows })).toBe(
      "'=total,id,label\r\n" +
        "-12345678901234567890.0123,-9007199254740993,' -22\r\n" +
        "12,-3,'+label\r\n0,1,'=total\r\n,2,'\tname\r\n3,4,'@label\r\n"
    );
  });
});

describe('downloading a query result', () => {
  const post = jest.mocked(apiPost);
  const org = 'demo-org';
  const sql = 'SELECT id FROM demo.orders ORDER BY id';
  const preview = { ...result, truncated: true, export_token: 'receipt' };
  const file = new Blob(['id\r\n1\r\n'], { type: 'text/csv;charset=utf-8' });
  const start = jest.fn(() => 'blob:download');
  const release = jest.fn();
  const originalCreate = URL.createObjectURL;
  const originalRelease = URL.revokeObjectURL;
  const previousOrg = localStorage.getItem('selectedOrg');

  beforeEach(() => {
    jest.useFakeTimers();
    post.mockReset();
    URL.createObjectURL = start.mockClear();
    URL.revokeObjectURL = release.mockClear();
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    localStorage.setItem('selectedOrg', org);
  });

  afterEach(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRelease;
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (previousOrg === null) localStorage.removeItem('selectedOrg');
    else localStorage.setItem('selectedOrg', previousOrg);
  });

  it('exports the loaded rows locally and releases the object URL after starting', async () => {
    await downloadQueryCsv(result, sql, org, new AbortController().signal);
    expect(post).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ type: 'text/csv;charset=utf-8' }));
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    expect(document.querySelector('a[download]')).toBeNull();
    expect(release).not.toHaveBeenCalled();
    jest.runOnlyPendingTimers();
    expect(release).toHaveBeenCalledWith('blob:download');
  });

  it('requires a receipt before requesting more than the preview', async () => {
    await expect(
      downloadQueryCsv({ ...result, truncated: true }, sql, org, new AbortController().signal)
    ).rejects.toThrow('Run this query again');
    expect(post).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('sends the exact statement, receipt, scope and abort signal', async () => {
    const { signal } = new AbortController();
    post.mockResolvedValueOnce(file);
    await downloadQueryCsv(preview, sql, org, signal);
    expect(post).toHaveBeenCalledWith(
      '/api/warehouse/explore/query/download',
      { sql, export_token: preview.export_token },
      { expectedOrg: org, responseType: 'blob', signal }
    );
    expect(start).toHaveBeenCalledWith(file);
  });

  it('discards a completed request if canceled before delivery', async () => {
    const controller = new AbortController();
    post.mockResolvedValueOnce(file);
    const pending = downloadQueryCsv(preview, sql, org, controller.signal);
    controller.abort();
    await pending;
    expect(start).not.toHaveBeenCalled();
  });

  it('stops if the selected organization changes during the download', async () => {
    post.mockResolvedValueOnce(file);
    const pending = downloadQueryCsv(preview, sql, org, new AbortController().signal);
    localStorage.setItem('selectedOrg', 'new-org');
    await expect(pending).rejects.toThrow('Organization changed');
    expect(start).not.toHaveBeenCalled();
  });

  it('never saves an error page as a CSV', async () => {
    post.mockResolvedValueOnce(new Blob(['Unavailable'], { type: 'text/html' }));
    await expect(downloadQueryCsv(preview, sql, org, new AbortController().signal)).rejects.toThrow(
      'Unexpected response'
    );
    expect(start).not.toHaveBeenCalled();
  });
});
