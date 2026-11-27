import { describe, expect, it } from 'vitest';
import { isVersionLower } from '../../../lib/api/version';

describe('isVersionLower', () => {
  it('compares numeric dotted versions', () => {
    expect(isVersionLower('1.1', '1.2')).toBe(true);
    expect(isVersionLower('1.2', '1.2')).toBe(false);
    expect(isVersionLower('1.10', '1.9')).toBe(false);
    expect(isVersionLower('1.2', '1.2.1')).toBe(true);
  });
  it('fails open on malformed input', () => {
    expect(isVersionLower('', '1.2')).toBe(false);
    expect(isVersionLower('1.2', 'abc')).toBe(false);
    expect(isVersionLower('1.2', '')).toBe(false);
    expect(isVersionLower('1..2', '1.3')).toBe(false);
  });
});
