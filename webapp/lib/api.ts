// Centralized API config and fetch utility

import { useAuthStore } from '@/stores/authStore';
import { rowAccessPreviewHeaders } from '@/lib/row-access-preview';

const API_BASE_URL = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:8002';

// The admin portal shares the normal session cookie — it signs in through
// POST /api/v2/login/ and every admin route is gated by @platform_admin_required. So a
// 401 refreshes through the SAME token endpoint as everything else. What stays
// admin-aware is only where we send the user when auth is unrecoverable: an admin route
// must land on /admin/login, not the product login.
const ADMIN_API_PREFIX = '/api/v1/admin';

// Signing in is not a session that can expire: a 401 from these endpoints means "those
// credentials are wrong", so there is nothing to refresh, nothing to log out of and
// nowhere to bounce to. The caller (the sign-in form) renders the message itself.
const AUTH_ENDPOINTS = ['/api/v2/login/', '/api/v2/token/refresh'];

export function isAdminPath(path: string): boolean {
  return path.startsWith(ADMIN_API_PREFIX);
}

export function isAuthEndpoint(path: string): boolean {
  return AUTH_ENDPOINTS.some((endpoint) => path.startsWith(endpoint));
}

function isAdminUiPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

/**
 * Where an unrecoverable auth failure should land the user.
 *
 * The BROWSER path decides first, because the admin portal signs in through the shared
 * /api/v2/login/ — not an /api/v1/admin/* path. Keying off the request alone sent a
 * failed admin sign-in to the product login. `path` is still the fallback, for an admin
 * call made from outside the /admin UI.
 */
export function adminAwareLoginPath(path: string, currentPath?: string): string {
  if (currentPath && isAdminUiPath(currentPath)) {
    return '/admin/login';
  }
  return isAdminPath(path) ? '/admin/login' : '/login';
}

// Track ongoing refresh request to prevent multiple simultaneous refreshes
let isRefreshing = false;
let refreshPromise: Promise<boolean> = Promise.resolve(false);

function getSelectOrg() {
  if (typeof window !== 'undefined') {
    return localStorage.getItem('selectedOrg') || undefined;
  }
  return undefined;
}

async function refreshAccessToken(): Promise<boolean> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/v2/token/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include', // Send cookies with request
    });

    if (!response.ok) {
      console.error('Token refresh failed:', response.status, response.statusText);
      return false;
    }

    // Cookie is automatically set by the server response
    return true;
  } catch (error) {
    console.error('Error refreshing token:', error);
    return false;
  }
}

function getHeaders(expectedOrg?: string) {
  const selectedOrgSlug = getSelectOrg();
  // A token refresh may finish after an org switch. Never replay a scoped request elsewhere.
  if (expectedOrg && selectedOrgSlug !== expectedOrg) {
    throw new Error('Organization changed. Reopen Explore to continue.');
  }
  return {
    'Content-Type': 'application/json',
    // No Authorization header needed - cookies are sent automatically
    ...(selectedOrgSlug ? { 'x-dalgo-org': selectedOrgSlug } : {}),
    ...rowAccessPreviewHeaders(),
  };
}

function handleAuthFailure(requestPath: string) {
  if (typeof window === 'undefined') {
    return;
  }

  // Don't redirect if we're on a public dashboard page
  const currentPath = window.location.pathname;
  if (
    currentPath.startsWith('/share/dashboard/') ||
    currentPath.startsWith('/public/dashboard/') ||
    currentPath.startsWith('/share/report/')
  ) {
    console.log('[handleAuthFailure] Ignoring auth failure on public page');
    return;
  }

  // One shared session now, so an admin 401 means the SAME session is gone: clear org
  // selection + auth store exactly as for any other route. Only the destination differs
  // — an admin route sends them to /admin/login rather than the product login.
  const loginPath = adminAwareLoginPath(requestPath, currentPath);

  localStorage.removeItem('selectedOrg');
  useAuthStore.getState().logout();
  if (currentPath !== loginPath) {
    window.location.href = loginPath;
  }
}

type ApiOptions = RequestInit & { expectedOrg?: string; responseType?: 'blob' };

interface ValidationDetail {
  msg?: string;
  loc?: (number | string)[];
}

interface ApiErrorBody {
  detail?: string | (string | ValidationDetail)[] | Record<string, unknown>;
  message?: string;
  error?: string;
}

function apiErrorMessage(data: ApiErrorBody | string | null, response: Response): string {
  if (!data) return 'API request failed';
  if (typeof data === 'string') return data;
  if (Array.isArray(data.detail)) {
    return data.detail
      .map((item) => {
        if (typeof item === 'string') return item;
        if (!item?.msg) return JSON.stringify(item);
        const location = item.loc?.[item.loc.length - 1];
        return location ? `${location}: ${item.msg}` : item.msg;
      })
      .join(', ');
  }
  if (data.detail)
    return typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail);
  return data.error || data.message || `API error: ${response.status} ${response.statusText}`;
}

async function parseApiResponse(response: Response, { responseType, expectedOrg }: ApiOptions) {
  // A failed export returns the same JSON errors as a preview.
  if (response.ok && responseType === 'blob') return response.blob();
  if (response.headers.get('content-type')?.includes('application/json')) {
    try {
      return await response.json();
    } catch (jsonError) {
      if (!expectedOrg) console.error('Failed to parse JSON response:', jsonError);
      return { error: 'Invalid JSON response from server' };
    }
  }
  // A proxy error may contain warehouse data. Keep it out of scoped messages and logs.
  if (expectedOrg) return { error: 'Unexpected server response.' };
  const text = await response.text();
  console.error('Non-JSON response:', text);
  return { error: `Server returned non-JSON response: ${text.substring(0, 100)}...` };
}

async function apiFetch(
  path: string,
  options: ApiOptions = {},
  retryCount = 0
): ReturnType<Response['json']> {
  const { expectedOrg, responseType, ...fetchOptions } = options;
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`;

  const isFormData = options.body instanceof FormData;

  const headers: HeadersInit = {
    ...(options.headers || {}),
    ...getHeaders(expectedOrg),
  };

  if (isFormData) {
    // Delete after merge so Content-Type from either source is removed,
    // letting the browser set multipart/form-data boundary automatically
    delete (headers as Record<string, string>)['Content-Type'];
  }

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      headers,
      credentials: 'include', // Always include cookies
    });

    // Handle 498 - access token expired, try to refresh using refresh token.
    // Sign-in endpoints are exempt from the whole recovery path: a rejection there
    // answers "are these credentials valid?", it is not an expired session. Refreshing,
    // clearing the store and navigating away all just stop the form from showing the
    // error (it used to throw the admin sign-in out to the product /login).
    if (response.status === 498 && !isAuthEndpoint(path)) {
      if (retryCount === 0) {
        // Prevent multiple simultaneous refresh attempts
        if (!isRefreshing) {
          isRefreshing = true;
          refreshPromise = refreshAccessToken().finally(() => {
            isRefreshing = false;
          });
        }

        const success = await refreshPromise;

        if (success) {
          // Retry the original request with the new access token cookie
          return apiFetch(path, options, retryCount + 1);
        }
      }

      // Refresh failed or retry still got 498 - logout the user.
      // `path` decides the destination: an /api/v1/admin/* route lands on /admin/login.
      handleAuthFailure(path);
      throw new Error('Authentication failed. Please log in again.');
    }

    // Handle 401 - completely unauthorized (blacklisted, invalid, or refresh token
    // expired). Nothing to refresh, so this logs out immediately — but sign-in
    // endpoints stay exempt for the same reason as above: a 401 from /api/v2/login/
    // is "wrong password", and the form has to be left alone to render it.
    if (response.status === 401 && !isAuthEndpoint(path)) {
      handleAuthFailure(path);
      throw new Error('Authentication failed. Please log in again.');
    }

    const data = await parseApiResponse(response, { expectedOrg, responseType });
    // Another tab can switch organizations during a preview or file download.
    if (expectedOrg) getHeaders(expectedOrg);

    if (!response.ok) {
      // Simplified error logging
      console.error('🚨 API Error:', {
        url,
        method: options.method || 'GET',
        status: response.status,
        statusText: response.statusText,
        responseData: expectedOrg ? undefined : data,
        timestamp: new Date().toISOString(),
      });

      const err = new Error(apiErrorMessage(data, response)) as Error & { status: number };
      err.status = response.status;
      throw err;
    }

    return data;
  } catch (error) {
    // Scoped error messages may include query text or warehouse values.
    if (options.signal?.aborted || expectedOrg) throw error;
    console.error('🔥 API Network Error:', error?.message || error);
    if (error instanceof Error) {
      throw error;
    }
    throw new Error('An unexpected error occurred');
  }
}

// Helper for GET requests
export function apiGet(path: string, options: ApiOptions = {}) {
  return apiFetch(path, { ...options, method: 'GET' });
}

// Helper for POST requests
export function apiPost(path: string, body: unknown, options: ApiOptions = {}) {
  return apiFetch(path, {
    ...options,
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// Helper for PUT requests. Pass a FormData body for file uploads — apiFetch
// already strips Content-Type so the browser sets the multipart boundary.
export function apiPut(path: string, body: unknown, options: RequestInit = {}) {
  return apiFetch(path, {
    ...options,
    method: 'PUT',
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
}

// Helper for PATCH requests
export function apiPatch(path: string, body: unknown, options: RequestInit = {}) {
  return apiFetch(path, {
    ...options,
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

// Helper for DELETE requests
export function apiDelete(path: string, options: RequestInit = {}) {
  return apiFetch(path, { ...options, method: 'DELETE' });
}

// Helper for public GET requests (no auth, no cookies)
export async function apiPublicGet(path: string) {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Public API error: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// Helper for public POST requests (no auth, no cookies)
export async function apiPublicPost(path: string, body: unknown, queryParams?: URLSearchParams) {
  const base = path.startsWith('http') ? path : `${API_BASE_URL}${path}`;
  const url = queryParams?.toString() ? `${base}?${queryParams}` : base;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    // Append the backend's own `detail` when there is one. Several endpoints return the
    // same status for different causes (e.g. /trial/activate 400s for both an expired
    // token and a rejected password); without the detail the caller can only show one
    // generic message and will name the wrong cause half the time.
    const detail = await response
      .json()
      .then((payload) => (typeof payload?.detail === 'string' ? payload.detail : ''))
      .catch(() => '');
    throw new Error(
      `Public API error: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ''}`
    );
  }
  return response.json();
}

// Helper for POST requests that return binary data
export async function apiPostBinary(path: string, body: unknown, options: RequestInit = {}) {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`;
  const headers: HeadersInit = {
    ...getHeaders(),
    ...(options.headers || {}),
  };

  const response = await fetch(url, {
    ...options,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: 'include', // Include cookies
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status} ${response.statusText}`);
  }

  return response.blob();
}

// Helper for GET requests that return binary data (e.g. file downloads)
export async function apiGetBinary(path: string, options: RequestInit = {}) {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`;
  const selectedOrgSlug = getSelectOrg();
  const headers: HeadersInit = {
    ...(selectedOrgSlug ? { 'x-dalgo-org': selectedOrgSlug } : {}),
    ...rowAccessPreviewHeaders(),
    ...(options.headers || {}),
  };

  const response = await fetch(url, {
    ...options,
    method: 'GET',
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status} ${response.statusText}`);
  }

  return response.blob();
}
