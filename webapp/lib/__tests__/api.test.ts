// jest.setup.ts globally mocks '@/lib/api' (stubbing apiGet/Post/…). These helpers are
// pure, so pull the REAL implementations past the mock.
const { adminAwareLoginPath, isAuthEndpoint } = jest.requireActual('@/lib/api');

// The admin portal shares the normal session, so refresh is no longer admin-aware —
// everything goes through /api/v2/token/refresh. What must stay admin-aware is the
// destination on unrecoverable auth failure: an /api/v1/admin/* route lands on
// /admin/login, never the product login.
describe('admin-aware auth routing', () => {
  it('sends admin auth failures to the admin login', () => {
    expect(adminAwareLoginPath('/api/v1/admin/orgs')).toBe('/admin/login');
  });

  it('sends normal auth failures to the normal login', () => {
    expect(adminAwareLoginPath('/api/currentuserv2')).toBe('/login');
  });
});

// The admin portal signs in through the SHARED /api/v2/login/, which is not an
// /api/v1/admin/* path — so the request path alone used to send a failed admin sign-in
// to the product /login, away from the form that was about to show the error.
describe('admin-aware auth routing follows the browser path', () => {
  it('keeps a failed admin sign-in on the admin login', () => {
    expect(adminAwareLoginPath('/api/v2/login/', '/admin/login')).toBe('/admin/login');
  });

  it('keeps any failure inside /admin on the admin login', () => {
    expect(adminAwareLoginPath('/api/currentuserv2', '/admin/organizations/1')).toBe(
      '/admin/login'
    );
    expect(adminAwareLoginPath('/api/currentuserv2', '/admin')).toBe('/admin/login');
  });

  it('does not treat a lookalike path as the admin portal', () => {
    expect(adminAwareLoginPath('/api/currentuserv2', '/administration')).toBe('/login');
  });

  it('still falls back to the request path outside the admin UI', () => {
    expect(adminAwareLoginPath('/api/v1/admin/orgs', '/dashboards')).toBe('/admin/login');
    expect(adminAwareLoginPath('/api/currentuserv2', '/dashboards')).toBe('/login');
  });
});

// A 401 from sign-in answers "wrong credentials"; it is not an expired session, so the
// refresh/logout/redirect recovery must not run and swallow the form's error.
describe('sign-in endpoints are exempt from the auth-failure recovery', () => {
  it('recognises the login and refresh endpoints', () => {
    expect(isAuthEndpoint('/api/v2/login/')).toBe(true);
    expect(isAuthEndpoint('/api/v2/token/refresh')).toBe(true);
  });

  it('does not exempt ordinary endpoints', () => {
    expect(isAuthEndpoint('/api/currentuserv2')).toBe(false);
    expect(isAuthEndpoint('/api/v1/admin/currentuser')).toBe(false);
  });
});

it('does not replay a warehouse request in another org after a token refresh', async () => {
  const { apiPost } = jest.requireActual('@/lib/api');
  const originalFetch = global.fetch;
  const originalOrg = localStorage.getItem('selectedOrg');
  localStorage.setItem('selectedOrg', 'original-org');
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce({ status: 498 })
    .mockImplementationOnce(async () => {
      localStorage.setItem('selectedOrg', 'new-org');
      return { ok: true };
    });
  global.fetch = fetchMock;
  try {
    await expect(
      apiPost('/api/warehouse/explore/query', { sql: 'SELECT 1' }, { expectedOrg: 'original-org' })
    ).rejects.toThrow('Organization changed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/v2/token/refresh');
  } finally {
    global.fetch = originalFetch;
    if (originalOrg === null) localStorage.removeItem('selectedOrg');
    else localStorage.setItem('selectedOrg', originalOrg);
  }
});

it.each([
  [{ detail: 'Read-only query required' }, 'Read-only query required'],
  [{ detail: [{ loc: ['body', 'sql'], msg: 'Too long' }, 'Invalid'] }, 'sql: Too long, Invalid'],
  [{ message: 'Query timed out' }, 'Query timed out'],
  [{ error: 'Failed to load' }, 'Failed to load'],
])('keeps the HTTP status and API message on errors', async (data, message) => {
  const { apiPost } = jest.requireActual('@/lib/api');
  const originalFetch = global.fetch;
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  global.fetch = jest.fn().mockResolvedValue({
    status: 400,
    ok: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => data,
  });
  try {
    await expect(
      apiPost('/api/warehouse/explore/query', { sql: 'SELECT 1' })
    ).rejects.toMatchObject({ status: 400, message });
  } finally {
    global.fetch = originalFetch;
    consoleError.mockRestore();
  }
});

describe('organization-scoped CSV requests', () => {
  const { apiPost } = jest.requireActual('@/lib/api');
  const originalFetch = global.fetch;
  const originalOrg = localStorage.getItem('selectedOrg');
  const path = '/api/warehouse/explore/query/download';
  const body = { sql: 'SELECT 1', export_token: 'receipt' };
  const options = { expectedOrg: 'local', responseType: 'blob' };

  beforeEach(() => {
    localStorage.setItem('selectedOrg', 'local');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    if (originalOrg === null) localStorage.removeItem('selectedOrg');
    else localStorage.setItem('selectedOrg', originalOrg);
  });

  it('keeps the requested file, organization and body through session renewal', async () => {
    const csv = new Blob(['id\r\n1\r\n'], { type: 'text/csv' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ status: 498 })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, blob: async () => csv });
    global.fetch = fetchMock;
    await expect(apiPost(path, body, options)).resolves.toBe(csv);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/v2/token/refresh');
    expect(fetchMock.mock.calls[2]).toEqual(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[2][1]).toMatchObject({
      headers: { 'x-dalgo-org': 'local' },
      body: JSON.stringify(body),
      credentials: 'include',
    });
  });

  it('drops an in-flight file after an organization switch', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      blob: async () => {
        localStorage.setItem('selectedOrg', 'changed');
        return new Blob(['id\r\n1\r\n'], { type: 'text/csv' });
      },
    });
    await expect(apiPost(path, body, options)).rejects.toThrow('Organization changed');
  });

  it('discards a preview if a different organization is selected while the response loads', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => {
        localStorage.setItem('selectedOrg', 'changed');
        return { data: { rows: [[1]] } };
      },
    });
    await expect(
      apiPost('/api/warehouse/explore/query', { sql: body.sql }, { expectedOrg: 'local' })
    ).rejects.toThrow('Organization changed');
  });

  it('returns a JSON error instead of treating an expired receipt as a CSV', async () => {
    const blob = jest.fn();
    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 409,
      ok: false,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ detail: 'Results expired' }),
      blob,
    });
    await expect(apiPost(path, body, options)).rejects.toMatchObject({
      status: 409,
      message: 'Results expired',
    });
    expect(blob).not.toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(console.error).mock.calls)).not.toContain('Results expired');
  });

  it('keeps a proxy response body out of the UI and logs', async () => {
    const text = jest.fn().mockResolvedValue('private response body');
    global.fetch = jest.fn().mockResolvedValueOnce({
      status: 502,
      ok: false,
      headers: new Headers({ 'content-type': 'text/html' }),
      text,
    });
    await expect(apiPost(path, body, options)).rejects.toMatchObject({
      status: 502,
      message: 'Unexpected server response.',
    });
    expect(text).not.toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(console.error).mock.calls)).not.toContain(
      'private response body'
    );
  });
});
