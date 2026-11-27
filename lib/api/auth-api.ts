import type { ApiClient } from './client';
import type { MeUser, Session } from './session';

type Tokens = { accessToken: string; refreshToken: string; expiresAt: string; user: MeUser };

function save(client: ApiClient, t: Tokens): Session {
  const s: Session = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, user: t.user };
  client.store.set(s);
  return s;
}

export async function loginWithPassword(client: ApiClient, email: string, password: string): Promise<Session> {
  const t = await client.request<Tokens>('POST', '/v1/auth/login', { body: { email, password }, auth: false });
  return save(client, t);
}

export async function exchangeCode(client: ApiClient, code: string, verifier: string): Promise<Session> {
  const t = await client.request<Tokens>('POST', '/v1/auth/token', { body: { code, codeVerifier: verifier }, auth: false });
  return save(client, t);
}

export async function fetchMe(client: ApiClient): Promise<MeUser> {
  const me = await client.request<MeUser>('GET', '/v1/me');
  const cur = client.store.get();
  if (cur) client.store.set({ accessToken: cur.accessToken, refreshToken: cur.refreshToken, expiresAt: cur.expiresAt, user: me });
  return me;
}

// 서버 호출이 실패해도(네트워크 등) 이 기기의 세션은 지운다.
export async function logout(client: ApiClient): Promise<void> {
  try {
    if (client.store.get()) await client.request<void>('POST', '/v1/auth/logout');
  } catch {
    // ignore
  }
  client.store.set(null);
}

export async function changePassword(client: ApiClient, current: string, next: string): Promise<void> {
  await client.request<void>('POST', '/v1/auth/password', { body: { currentPassword: current, newPassword: next } });
}

export async function requestPasswordReset(client: ApiClient, email: string): Promise<void> {
  await client.request<unknown>('POST', '/v1/auth/password-reset/request', { body: { email }, auth: false });
}

export async function confirmPasswordReset(client: ApiClient, token: string, next: string): Promise<void> {
  await client.request<void>('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: next }, auth: false });
}

export async function deleteAccountApi(client: ApiClient): Promise<void> {
  await client.request<void>('DELETE', '/v1/account');
  client.store.set(null);
}

// 닉네임 변경(PATCH /v1/profile). 성공하면 store의 user.displayName을 새 값으로 맞춘다.
export async function updateDisplayName(client: ApiClient, displayName: string): Promise<void> {
  await client.request<unknown>('PATCH', '/v1/profile', { body: { displayName } });
  await fetchMe(client);
}

export function oauthStartUrl(baseUrl: string, provider: 'google' | 'apple', client: 'web' | 'native', challenge: string): string {
  return baseUrl.replace(/\/+$/, '') + '/v1/auth/oauth/' + provider + '/start?client=' + client + '&code_challenge=' + encodeURIComponent(challenge);
}

export function oauthErrorMessage(code: string | null): string {
  if (code === 'email_in_use') return '이미 다른 방법으로 가입된 이메일입니다. 처음 가입한 방법으로 로그인해 주세요.';
  if (code === 'invalid_state') return '로그인 시간이 지났습니다. 다시 시도해 주세요.';
  return '로그인 중 문제가 생겼습니다. 다시 시도해 주세요.';
}
