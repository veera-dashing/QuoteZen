'use client';

/** Get API base URL: defaults to '/api' in production/staging and 'http://localhost:4000' in local dev */
export function getApiUrl(): string {
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL;
  }
  if (typeof window !== 'undefined') {
    // If accessing standalone local development on port 3000 (direct Fastify on port 4000)
    if (
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
      window.location.port === '3000'
    ) {
      return 'http://localhost:4000';
    }
    // In all production, staging, Nginx reverse proxy, mobile, and custom domain environments:
    return '/api';
  }
  return 'http://localhost:4000';
}

const TOKEN_KEY = 'quotezen_token';
const USER_KEY = 'quotezen_user';

export type Role = 'admin' | 'sales' | 'viewer' | 'director' | 'manager';
/** Stored preference. 'system' follows the OS; the value applied to the DOM is only light | dark. */
export type Theme = 'light' | 'dark' | 'system';
export interface SessionUser {
  id: string;
  email: string;
  role: Role;
  themePreference?: Theme;
}
// Dedicated key read by the pre-paint script in the root layout (avoids a flash of the wrong theme).
export const THEME_KEY = 'quotezen_theme';

export const getToken = (): string | null =>
  typeof window === 'undefined' ? null : window.localStorage.getItem(TOKEN_KEY);

export const setToken = (token: string): void => window.localStorage.setItem(TOKEN_KEY, token);
export const clearToken = (): void => {
  window.localStorage.removeItem(TOKEN_KEY);
  window.localStorage.removeItem(USER_KEY);
};

/**
 * Sliding session: the API sends a fresh token in X-Refresh-Token once the current one is past
 * half its life. Keeping it means someone working all day is never logged out mid-quote.
 */
const adoptRefreshedToken = (res: Response): void => {
  const fresh = res.headers.get('x-refresh-token');
  if (fresh && typeof window !== 'undefined') setToken(fresh);
};

/** Only same-site paths are allowed as a post-login destination (blocks open redirects). */
export const safeNextPath = (next: string | null | undefined): string | null =>
  next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') && !next.startsWith('/login')
    ? next
    : null;

/** The login URL that brings the user back to the page they are on after signing in. */
export const loginPath = (): string => {
  if (typeof window === 'undefined') return '/login';
  const here = safeNextPath(window.location.pathname + window.location.search);
  return here ? `/login?next=${encodeURIComponent(here)}` : '/login';
};

/** Session ran out: clear it and send the user to sign in, then back to where they were. */
const sessionExpired = (): never => {
  clearToken();
  if (!window.location.pathname.startsWith('/login')) window.location.href = loginPath();
  throw new ApiError(401, 'unauthorized', 'Session expired');
};

export const getUser = (): SessionUser | null => {
  if (typeof window === 'undefined') return null;
  const raw = window.localStorage.getItem(USER_KEY);
  if (raw) {
    try {
      return JSON.parse(raw) as SessionUser;
    } catch {
      /* fall through to token decode */
    }
  }
  // Fall back to decoding the JWT payload (resilient across reloads / older sessions).
  const token = getToken();
  if (!token) return null;
  try {
    const payload = JSON.parse(atob(token.split('.')[1] ?? '')) as SessionUser;
    return payload.role ? payload : null;
  } catch {
    return null;
  }
};

export const getRole = (): Role | null => getUser()?.role ?? null;

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export async function api<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const token = getToken();
  const res = await fetch(`${getApiUrl()}${path}`, {
    ...options,
    headers: {
      // Only declare a JSON body when one is actually sent (avoids empty-body 400s on POSTs).
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });

  // A 401 only means "session expired" when we sent a session; a wrong password on /login is a plain error.
  if (res.status === 401 && token && typeof window !== 'undefined') sessionExpired();
  adoptRefreshedToken(res);

  if (res.status === 204) return undefined as T;

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = body?.error ?? {};
    throw new ApiError(res.status, err.code ?? 'error', err.message ?? 'Request failed', err.details);
  }
  return body as T;
}

/**
 * Upload a single file via multipart/form-data to an authenticated endpoint (P1-19e).
 * The browser sets the multipart Content-Type (with boundary) automatically — do NOT set it here.
 */
export async function uploadFile<T = unknown>(path: string, file: File): Promise<T> {
  const token = getToken();
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`${getApiUrl()}${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  // A 401 only means "session expired" when we sent a session; a wrong password on /login is a plain error.
  if (res.status === 401 && token && typeof window !== 'undefined') sessionExpired();
  adoptRefreshedToken(res);
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = body?.error ?? {};
    throw new ApiError(res.status, err.code ?? 'error', err.message ?? 'Upload failed', err.details);
  }
  return body as T;
}

/** Fetch an authenticated binary endpoint and trigger a browser download. */
export const downloadFile = async (path: string, filename: string): Promise<void> => {
  const token = getToken();
  const res = await fetch(`${getApiUrl()}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (res.status === 401) sessionExpired();
  adoptRefreshedToken(res);
  if (!res.ok) throw new ApiError(res.status, 'error', 'Download failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

export const login = async (email: string, password: string): Promise<void> => {
  const res = await api<{ token: string; user: SessionUser }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  setToken(res.token);
  if (res.user) {
    window.localStorage.setItem(USER_KEY, JSON.stringify(res.user));
    // Seed the preference so the pre-paint script picks it up on the next navigation, and apply the
    // resolved theme now (a 'system' preference resolves against the OS via prefers-color-scheme).
    const pref: Theme = res.user.themePreference ?? 'dark';
    window.localStorage.setItem(THEME_KEY, pref);
    if (typeof document !== 'undefined') {
      const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      document.documentElement.dataset.theme =
        pref === 'light' ? 'light' : pref === 'dark' ? 'dark' : prefersDark ? 'dark' : 'light';
    }
  }
};
