import { describe, expect, it } from 'vitest';
import { challengeS256, createVerifier } from '../../../lib/api/pkce';

describe('pkce', () => {
  it('creates a valid verifier', () => {
    const a = createVerifier();
    expect(a.length).toBeGreaterThanOrEqual(43);
    expect(a.length).toBeLessThanOrEqual(128);
    expect(a).toMatch(/^[A-Za-z0-9._~-]+$/);
    expect(createVerifier()).not.toBe(a);
  });
  it('matches RFC 7636 appendix B', async () => {
    expect(await challengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
  it('produces 43 char base64url without padding', async () => {
    const c = await challengeS256(createVerifier());
    expect(c).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
