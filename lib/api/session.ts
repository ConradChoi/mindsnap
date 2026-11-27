export type MeUser = { id: string; email: string | null; displayName: string | null; providers: string[] };
export type Session = { accessToken: string; refreshToken: string; expiresAt: string; user: MeUser };

export interface SessionStore {
  get(): Session | null;
  set(s: Session | null): void;
  subscribe(cb: (s: Session | null) => void): () => void;
}

function createNotifier() {
  let listeners: Array<(s: Session | null) => void> = [];
  return {
    subscribe(cb: (s: Session | null) => void): () => void {
      listeners.push(cb);
      return () => {
        listeners = listeners.filter((l) => l !== cb);
      };
    },
    notify(s: Session | null): void {
      listeners.slice().forEach((l) => l(s));
    },
  };
}

export function createMemorySessionStore(): SessionStore {
  let current: Session | null = null;
  const n = createNotifier();
  return {
    get: () => current,
    set(s) {
      current = s;
      n.notify(s);
    },
    subscribe: n.subscribe,
  };
}

export function createLocalSessionStore(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, key = 'mindsnap.session'): SessionStore {
  const n = createNotifier();
  return {
    get() {
      let raw: string | null = null;
      try {
        raw = storage.getItem(key);
      } catch {
        return null;
      }
      if (!raw) return null;
      try {
        const v = JSON.parse(raw);
        if (v && typeof v === 'object' && typeof v.accessToken === 'string' && typeof v.refreshToken === 'string' && v.user && typeof v.user === 'object' && typeof v.user.id === 'string') return v as Session;
      } catch {
        // fallthrough
      }
      try {
        storage.removeItem(key);
      } catch {
        // ignore
      }
      return null;
    },
    set(s) {
      try {
        if (s) storage.setItem(key, JSON.stringify(s));
        else storage.removeItem(key);
      } catch {
        // 저장 실패(용량·사생활 보호 모드)는 무시한다. 알림은 계속 보낸다.
      }
      n.notify(s);
    },
    subscribe: n.subscribe,
  };
}

// 이전 인증 라이브러리(sb- 접두사)가 남긴 localStorage 키(sb-<ref>-auth-token, ...-code-verifier)를 지운다.
export function removeLegacyKeys(storage: Pick<Storage, 'length' | 'key' | 'removeItem'>): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith('sb-')) keys.push(k);
    }
    keys.forEach((k) => storage.removeItem(k));
  } catch {
    // 저장소를 못 쓰는 환경은 무시한다.
  }
}
