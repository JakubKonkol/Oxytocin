import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferExitDestroy } from './pty-drain';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const fakePty = () => {
  const socket = {
    bytesRead: 0,
    destroyed: false,
    paused: false,
    destroyCalls: 0,
    isPaused() {
      return this.paused;
    },
    destroy() {
      this.destroyCalls++;
      this.destroyed = true;
      return this;
    },
  };
  return { pty: { _socket: socket }, socket };
};

describe('deferExitDestroy', () => {
  it("destroys node-pty's read stream only once it read nothing for a while and is not paused", () => {
    const { pty, socket } = fakePty();
    deferExitDestroy(pty, { quietMs: 100, maxMs: 3000 });
    pty._socket.destroy();
    // Output is still being read, then the stream is paused: not drained yet.
    socket.bytesRead = 1000;
    vi.advanceTimersByTime(100);
    socket.bytesRead = 2000;
    socket.paused = true;
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(100);
    expect(socket.destroyCalls).toBe(0);
    socket.paused = false;
    socket.bytesRead = 2500;
    vi.advanceTimersByTime(100);
    expect(socket.destroyCalls).toBe(0);
    vi.advanceTimersByTime(100);
    expect(socket.destroyCalls).toBe(1);
  });

  it('destroys at the latest after the maximum wait, once', () => {
    const { pty, socket } = fakePty();
    deferExitDestroy(pty, { quietMs: 100, maxMs: 500 });
    pty._socket.destroy();
    pty._socket.destroy();
    for (let i = 0; i < 10; i++) {
      socket.bytesRead += 10;
      vi.advanceTimersByTime(100);
    }
    expect(socket.destroyCalls).toBe(1);
  });

  it('stops waiting when the stream closes by itself; leaves other objects alone', () => {
    const { pty, socket } = fakePty();
    deferExitDestroy(pty);
    pty._socket.destroy();
    socket.bytesRead = 10;
    socket.destroyed = true;
    vi.advanceTimersByTime(5000);
    expect(socket.destroyCalls).toBe(0);
    expect(() => deferExitDestroy({})).not.toThrow();
    expect(() => deferExitDestroy(null)).not.toThrow();
  });
});
