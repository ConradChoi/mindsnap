import { describe, expect, it } from 'vitest';
import { removeLegacyKeys } from '../../../lib/api/session';

function fakeStorage(init: Record<string, string>) {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    keys: () => Array.from(m.keys()).sort(),
  };
}

describe('removeLegacyKeys', () => {
  it('removes every sb- key and keeps the rest', () => {
    const s = fakeStorage({
      'sb-abc-auth-token': '1',
      'sb-abc-auth-token-code-verifier': '2',
      'sb-xyz-auth-token': '3',
      'mindsnap.session': '4',
      'mindsnap_banner_hidden': 'true',
      'sbx': 'keep',
    });
    removeLegacyKeys(s);
    expect(s.keys()).toEqual(['mindsnap.session', 'mindsnap_banner_hidden', 'sbx']);
  });
  it('never throws', () => {
    expect(() =>
      removeLegacyKeys({
        get length(): number {
          throw new Error('blocked');
        },
        key: () => null,
        removeItem: () => undefined,
      }),
    ).not.toThrow();
  });
});
