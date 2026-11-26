import { describe, expect, it, vi } from 'vitest';
import { DRAIN_DEADLINE_MS, shutdownSteps, withDeadline } from '../src/shutdown.js';

describe('withDeadline', () => {
  it('resolves true when the work finishes in time', async () => {
    expect(await withDeadline(async () => {}, 1000)).toBe(true);
  });

  it('resolves false once the deadline passes and does not wait for hung work', async () => {
    vi.useFakeTimers();
    try {
      const p = withDeadline(() => new Promise<void>(() => {}), 20_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await p).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing work counts as finished (false is only for the deadline) and does not throw', async () => {
    expect(await withDeadline(async () => { throw new Error('x'); }, 1000)).toBe(true);
  });
});

describe('shutdownSteps', () => {
  it('stops the scheduler, drains with a deadline well inside systemd TimeoutStopSec, then ends the pool', async () => {
    expect(DRAIN_DEADLINE_MS).toBeLessThanOrEqual(20_000);
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const warns: string[] = [];
      const done = shutdownSteps({
        stop: () => void order.push('stop'),
        drain: () => new Promise<void>(() => void order.push('drain')), // hangs forever
        endPool: async () => void order.push('pool'),
        warn: (m) => void warns.push(m),
      });
      await vi.advanceTimersByTimeAsync(DRAIN_DEADLINE_MS);
      await done;
      expect(order).toEqual(['stop', 'drain', 'pool']);
      expect(warns).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
