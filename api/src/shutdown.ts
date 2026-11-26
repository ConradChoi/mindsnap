// Shutdown budget: systemd sends SIGKILL after TimeoutStopSec (default 90 s). Waiting for the running daily job and
// sentiment run is capped so the process always ends well inside that, even when a step hangs (stuck S3/Google call).
export const DRAIN_DEADLINE_MS = 20_000;
export const POOL_END_DEADLINE_MS = 5_000;

/** true when `work` settled (resolved or rejected) before the deadline, false when the deadline passed first */
export async function withDeadline(work: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work().then(() => true, () => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Order: no new ticks, wait (capped) for the in-flight daily job and sentiment run, then end the pool (capped: pool.end
// waits for checked-out clients, which a step abandoned at the deadline may still hold).
export async function shutdownSteps(s: { stop(): void; drain(): Promise<void>; endPool(): Promise<void>; warn(msg: string): void }): Promise<void> {
  s.stop();
  if (!(await withDeadline(() => s.drain(), DRAIN_DEADLINE_MS))) s.warn('shutdown: drain deadline passed, closing without waiting further');
  if (!(await withDeadline(() => s.endPool(), POOL_END_DEADLINE_MS))) s.warn('shutdown: pool did not close in time');
}
