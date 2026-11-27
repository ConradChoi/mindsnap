import type { ApiClient } from './client';
import { isVersionLower } from './version';

export type AppConfig = {
  minVersion: { ios: string; android: string };
  storeUrls: { ios: string; android: string };
};

export type AppPlatform = 'ios' | 'android' | 'web';

function isStr(v: unknown): v is string {
  return typeof v === 'string';
}

function parseConfig(raw: unknown): AppConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { minVersion?: Record<string, unknown>; storeUrls?: Record<string, unknown> };
  const m = r.minVersion;
  const s = r.storeUrls;
  if (!m || !s) return null;
  if (!isStr(m.ios) || !isStr(m.android) || !isStr(s.ios) || !isStr(s.android)) return null;
  return { minVersion: { ios: m.ios, android: m.android }, storeUrls: { ios: s.ios, android: s.android } };
}

// 실패하거나 모양이 이상하면 null(호출한 쪽은 앱을 막지 않는다).
export async function fetchAppConfig(client: ApiClient): Promise<AppConfig | null> {
  try {
    const raw = await client.request<unknown>('GET', '/v1/app-config', { auth: false });
    return parseConfig(raw);
  } catch {
    return null;
  }
}

export function needsUpdate(config: AppConfig | null, platform: AppPlatform, current: string): boolean {
  if (!config || platform === 'web') return false;
  // 스토어 주소가 비어 있으면 눌러도 갈 곳이 없으므로 막지 않는다.
  if (!config.storeUrls[platform].trim()) return false;
  return isVersionLower(current, config.minVersion[platform]);
}
