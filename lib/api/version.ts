function parts(v: string): number[] | null {
  if (typeof v !== 'string' || v === '') return null;
  const out: number[] = [];
  const segs = v.split('.');
  for (let i = 0; i < segs.length; i++) {
    if (!/^\d+$/.test(segs[i])) return null;
    out.push(parseInt(segs[i], 10));
  }
  return out;
}

// 확실히 낮을 때만 true. 형식이 이상하면 false(fail-open).
export function isVersionLower(current: string, min: string): boolean {
  const a = parts(current);
  const b = parts(min);
  if (!a || !b) return false;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}
