import { createApiClient, type ApiClient } from './client';
import { createLocalSessionStore, createMemorySessionStore, removeLegacyKeys } from './session';

const DEFAULT_API_URL = 'https://api.mindsnap.ylia.io';

function resolveBaseUrl(): string {
  const env = typeof process !== 'undefined' && process.env ? process.env.NEXT_PUBLIC_API_URL : undefined;
  const v = (env || '').trim().replace(/\/+$/, '');
  return v || DEFAULT_API_URL;
}

export const API_BASE_URL = resolveBaseUrl();

let instance: ApiClient | null = null;

export function getApi(): ApiClient {
  if (instance) return instance;
  const hasWindow = typeof window !== 'undefined';
  if (hasWindow) {
    try {
      removeLegacyKeys(window.localStorage);
    } catch {
      // ignore
    }
  }
  const client = createApiClient({
    baseUrl: API_BASE_URL,
    fetch: globalThis.fetch.bind(globalThis),
    store: hasWindow ? createLocalSessionStore(window.localStorage) : createMemorySessionStore(),
  });
  // 서버 렌더 중 만든 메모리 store 클라이언트는 브라우저에서 다시 만들도록 캐시하지 않는다.
  if (hasWindow) instance = client;
  return client;
}

export function setApiForTests(client: ApiClient | null): void {
  instance = client;
}
