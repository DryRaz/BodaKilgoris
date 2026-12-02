/**
 * Safety-net polling that sits next to Realtime. Realtime delivers changes instantly; the poll only
 * exists for flaky connections. While the Realtime channel reports SUBSCRIBED it runs at HALF speed
 * (every 2nd tick); as soon as the socket is down it runs at full speed again. Hidden tabs never poll.
 * Halving the background traffic matters on slow mobile networks: those requests compete with the
 * ones the user is actually waiting for.
 */
export function startSafetyPoll(run: () => void, everyMs: number, isRealtimeUp: () => boolean): () => void {
  let tick = 0;
  const id = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    tick++;
    if (isRealtimeUp() && tick % 2 === 1) return;
    run();
  }, everyMs);
  return () => clearInterval(id);
}
