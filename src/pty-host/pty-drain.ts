/** The part of node-pty's (Unix) PTY read stream that the drain uses. */
interface PtyReadStream {
  destroy(): unknown;
  isPaused(): boolean;
  readonly bytesRead: number;
  readonly destroyed: boolean;
}

export interface DrainOptions {
  /** The stream counts as drained once it read nothing for this long while not paused. */
  quietMs?: number;
  /** Destroyed at the latest after this long (a process in the background can keep the PTY open). */
  maxMs?: number;
}

/**
 * node-pty (Unix) destroys the PTY's read stream 200 ms after the process exits, if the stream has not closed by then
 * (a guard against streams that never close). Under load, or while flow control has paused the stream, the
 * process's last output is still unread at that point and would be lost. This defers that destroy until the stream
 * is drained: nothing read for `quietMs` (100 ms) while not paused, or at most `maxMs` (3 s). Oxytocin itself never
 * destroys the stream (it kills the process), so node-pty's exit guard is the only caller.
 */
export function deferExitDestroy(pty: unknown, o: DrainOptions = {}): void {
  const socket = (pty as { _socket?: Partial<PtyReadStream> } | null)?._socket;
  if (
    !socket ||
    typeof socket.destroy !== 'function' ||
    typeof socket.isPaused !== 'function' ||
    typeof socket.bytesRead !== 'number'
  )
    return;
  const stream = socket as PtyReadStream & { destroy: () => unknown };
  const destroy = stream.destroy.bind(stream);
  const quietMs = o.quietMs ?? 100;
  const maxMs = o.maxMs ?? 3000;
  let draining = false;
  stream.destroy = () => {
    if (draining) return stream;
    draining = true;
    const start = Date.now();
    let read = stream.bytesRead;
    const timer = setInterval(() => {
      const now = stream.bytesRead;
      const quiet = now === read && !stream.isPaused();
      read = now;
      if (stream.destroyed) clearInterval(timer);
      else if (quiet || Date.now() - start >= maxMs) {
        clearInterval(timer);
        destroy();
      }
    }, quietMs);
    return stream;
  };
}
