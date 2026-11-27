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
  // true = 갱신됨, false = 서버가 거절(400/401/403 또는 이상한 응답)해 로그아웃 처리함.
  // 네트워크 실패·5xx 등은 세션을 그대로 두고 그 오류를 throw한다.
  function refresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    const current = store.get();
    if (!current) return Promise.resolve(false);
    const p = (async () => {
      const res = await send('POST', '/v1/auth/refresh', { body: { refreshToken: current.refreshToken } }, null);
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        // 다른 탭이 같은 갱신 토큰으로 먼저 갱신해 새 세션을 저장했다면 그 세션을 지우지 않는다.
        const other = store.get();
        if (other && other.refreshToken !== current.refreshToken) return true;
        store.set(null);
        return false;
      }
      if (!res.ok) {
        let data: unknown;
        try {
          data = await res.json();
        } catch {
          data = undefined;
        }
        throw toApiError(res.status, data);
      }
      let t: Partial<Tokens> | null = null;
      try {
        t = (await res.json()) as Partial<Tokens>;
      } catch {
        t = null;
      }
      if (!t || typeof t.accessToken !== 'string' || typeof t.refreshToken !== 'string' || typeof t.expiresAt !== 'string') {
        store.set(null);
        return false;
      }
      const latest = store.get() || current;
      store.set({ accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, user: latest.user });
      return true;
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
      const cur = store.get();
      if (cur && cur.accessToken !== session.accessToken) {
        // 늦게 도착한 401: 이미 다른 요청이 갱신했으니 새 토큰으로 한 번만 다시 보낸다.
        res = await send(method, path, o, cur.accessToken);
      } else if (cur && (await refresh())) {
        const again = store.get();
        res = await send(method, path, o, again ? again.accessToken : null);
      }
    }
    return parse<T>(res);
  }

  return { request, store, baseUrl };
}
