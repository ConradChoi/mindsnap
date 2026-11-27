import { networkError, toApiError } from './errors';
import type { Session, SessionStore } from './session';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type RequestOptions = { body?: unknown; query?: Record<string, string | number | undefined>; auth?: boolean };

export interface ApiClient {
  request<T>(method: HttpMethod, path: string, opts?: RequestOptions): Promise<T>;
  store: SessionStore;
  baseUrl: string;
}

type Tokens = { accessToken: string; refreshToken: string; expiresAt: string };

export function createApiClient(opts: { baseUrl: string; fetch: typeof fetch; store: SessionStore }): ApiClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch;
  const store = opts.store;

  function buildUrl(path: string, query?: RequestOptions['query']): string {
    let url = baseUrl + path;
    if (query) {
      const parts: string[] = [];
      Object.keys(query).forEach((k) => {
        const v = query[k];
        if (v !== undefined) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
      });
      if (parts.length) url += '?' + parts.join('&');
    }
    return url;
  }

  async function send(method: HttpMethod, path: string, o: RequestOptions, token: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (o.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    if (token) headers['Authorization'] = 'Bearer ' + token;
    try {
      return await doFetch(buildUrl(path, o.query), { method, headers, body });
    } catch {
      throw networkError();
    }
  }

  async function parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as unknown as T;
    let data: unknown;
    let parsed = true;
    try {
      data = await res.json();
    } catch {
      parsed = false;
    }
    if (!res.ok) throw toApiError(res.status, parsed ? data : undefined);
    return data as T;
  }

  let refreshing: Promise<boolean> | null = null;

  // 동시에 하나만: 진행 중인 갱신 Promise를 공유한다(갱신 토큰 회전 때문에 두 번 부르면 두 번째가 실패한다).
  function refresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    const current = store.get();
    if (!current) return Promise.resolve(false);
    const p = (async () => {
      try {
        const res = await send('POST', '/v1/auth/refresh', { body: { refreshToken: current.refreshToken } }, null);
        if (!res.ok) {
          store.set(null);
          return false;
        }
        const t = (await res.json()) as Tokens;
        const latest = store.get() || current;
        const next: Session = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, user: latest.user };
        store.set(next);
        return true;
      } catch {
        // 네트워크 실패나 이상한 응답: 세션은 그대로 두고 갱신 실패로만 처리한다.
        return false;
      }
    })();
    refreshing = p;
    const clear = () => {
      refreshing = null;
    };
    p.then(clear, clear);
    return p;
  }

  async function request<T>(method: HttpMethod, path: string, o: RequestOptions = {}): Promise<T> {
    const useAuth = o.auth !== false;
    const session = useAuth ? store.get() : null;
    let res = await send(method, path, o, session ? session.accessToken : null);
    if (res.status === 401 && session) {
      if (await refresh()) {
        const again = store.get();
        res = await send(method, path, o, again ? again.accessToken : null);
      }
    }
    return parse<T>(res);
  }

  return { request, store, baseUrl };
}
