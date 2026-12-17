import assert from "node:assert/strict";
import test from "node:test";
import {
  TERMINAL_OUTPUT_BATCH_MS,
  createAlternateScreenState,
  createInteractiveOutputCoalescer,
  createTouchScrollGesture,
  createWheelScrollCoalescer,
  pushAlternateScreenState,
  resetAlternateScreenState,
  shouldPreventTerminalTouchMove,
  terminalOutputDelay,
} from "../src/client/src/terminal-pane-runtime.js";

const createFrameScheduler = () => {
  let nextFrame = 1;
  const callbacks = new Map<number, () => void>();
  return {
    requestFrame: (callback: () => void) => {
      const frame = nextFrame++;
      callbacks.set(frame, callback);
      return frame;
    },
    cancelFrame: (frame: number) => callbacks.delete(frame),
    runFrame: () => {
      const queued = [...callbacks.values()];
      callbacks.clear();
      for (const callback of queued) callback();
    },
    pendingFrames: () => callbacks.size,
  };
};

test("alternate-screen tracking handles split DEC sequences without changing bytes", () => {
  const state = createAlternateScreenState();
  const first = "before\x1b[?10";
  const second = "49hafter";
  assert.equal(pushAlternateScreenState(state, first), false);
  assert.equal(pushAlternateScreenState(state, second), true);
  assert.equal(pushAlternateScreenState(state, "\x1b[?1049l"), false);
  resetAlternateScreenState(state);
  assert.deepEqual(state, { active: false, carry: "" });
});

test("output delay keeps normal output low latency and follows mutable alternate-screen frame rates", () => {
  assert.equal(terminalOutputDelay(false, 15, 0, 1), TERMINAL_OUTPUT_BATCH_MS);
  assert.equal(terminalOutputDelay(false, 15, 100, 120, 110), 0);
  assert.equal(terminalOutputDelay(true, 15, 100, 120, 110), 0);
  assert.equal(terminalOutputDelay(true, 15, 0, 300), 0);
  assert.equal(terminalOutputDelay(true, 15, 100, 120), 67);
  assert.equal(terminalOutputDelay(true, 30, 100, 120), 33);
  assert.equal(terminalOutputDelay(true, 60, 100, 120), 17);
});

test("interactive output coalescer flushes leading chunk immediately and coalesces intra-frame bursts", () => {
  const scheduler = createFrameScheduler();
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const flushed: Array<{ text: string; fromFrame: boolean }> = [];
  const coalescer = createInteractiveOutputCoalescer({
    flush: (text, fromFrame) => flushed.push({ text, fromFrame }),
    setTimer: (cb) => {
      const id = nextTimer++;
      timers.set(id, cb);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    ...scheduler,
  });

  // Leading-edge interactive chunk flushes immediately with 0ms delay.
  coalescer.push("a", 0);
  assert.deepEqual(flushed, [{ text: "a", fromFrame: false }]);
  assert.equal(scheduler.pendingFrames(), 1);

  // Burst chunks arriving within the same frame coalesce into one single write
  // marked fromFrame=true so the renderer paints in the same animation frame.
  coalescer.push("b", 0);
  coalescer.push("c", 0);
  coalescer.push("d", 0);
  assert.deepEqual(flushed, [{ text: "a", fromFrame: false }]);

  scheduler.runFrame();
  assert.deepEqual(flushed, [
    { text: "a", fromFrame: false },
    { text: "bcd", fromFrame: true },
  ]);

  // After one idle animation frame, the next single keystroke gets the leading-edge fast path again.
  scheduler.runFrame();
  assert.equal(scheduler.pendingFrames(), 0);
  coalescer.push("e", 0);
  assert.deepEqual(flushed, [
    { text: "a", fromFrame: false },
    { text: "bcd", fromFrame: true },
    { text: "e", fromFrame: false },
  ]);
});

test("wheel scrolling coalesces deltas and preserves fractional residuals", () => {
  const scheduler = createFrameScheduler();
  const scrolls: number[] = [];
  const coalescer = createWheelScrollCoalescer({
    scrollLines: (lines) => scrolls.push(lines),
    ...scheduler,
  });

  coalescer.push(0.6);
  coalescer.push(0.6);
  assert.equal(scheduler.pendingFrames(), 1);
  scheduler.runFrame();
  assert.deepEqual(scrolls, [1]);
  coalescer.push(0.8);
  scheduler.runFrame();
  assert.deepEqual(scrolls, [1, 1]);
});

test("wheel scrolling cancels opposite-direction pending deltas and disposes frames", () => {
  const scheduler = createFrameScheduler();
  const scrolls: number[] = [];
  const coalescer = createWheelScrollCoalescer({
    scrollLines: (lines) => scrolls.push(lines),
    ...scheduler,
  });

  coalescer.push(0);
  coalescer.push(Number.NaN);
  coalescer.push(Number.POSITIVE_INFINITY);
  assert.equal(scheduler.pendingFrames(), 0);
  coalescer.push(1);
  coalescer.push(-1);
  assert.equal(scheduler.pendingFrames(), 0);
  coalescer.push(2);
  assert.equal(scheduler.pendingFrames(), 1);
  coalescer.dispose();
  assert.equal(scheduler.pendingFrames(), 0);
  scheduler.runFrame();
  coalescer.push(3);
  assert.deepEqual(scrolls, []);
});

test("touch scrolling distinguishes taps and converts swipes into terminal lines", () => {
  const gesture = createTouchScrollGesture();

  gesture.start(1, 20, 100);
  assert.deepEqual(gesture.move(1, 20, 95, 20), { handled: false, lines: 0 });
  assert.deepEqual(gesture.end(1), { handled: true, tap: true });

  gesture.start(2, 20, 100);
  assert.deepEqual(gesture.move(2, 22, 60, 20), { handled: true, lines: 2 });
  assert.deepEqual(gesture.move(2, 23, 50, 20), { handled: true, lines: 0 });
  assert.deepEqual(gesture.move(2, 24, 40, 20), { handled: true, lines: 1 });
  assert.deepEqual(gesture.end(2), { handled: true, tap: false });
});

test("touch scrolling ignores unrelated pointers and resets cancelled gestures", () => {
  const gesture = createTouchScrollGesture();
  gesture.start(3, 20, 20);
  assert.deepEqual(gesture.move(4, 20, 60, 20), { handled: false, lines: 0 });
  assert.deepEqual(gesture.end(4), { handled: false, tap: false });
  assert.deepEqual(gesture.move(3, 20, 60, 20), { handled: true, lines: -2 });
  gesture.cancel();
  assert.deepEqual(gesture.end(3), { handled: false, tap: false });
});

test("touch scrolling direction-locks horizontal swipes without emitting wheel lines", () => {
  const gesture = createTouchScrollGesture();
  gesture.start(5, 2, 100);
  assert.deepEqual(gesture.move(5, 42, 106, 20), { handled: true, lines: 0 });
  assert.deepEqual(gesture.move(5, 80, 118, 20), { handled: true, lines: 0 });
  assert.deepEqual(gesture.end(5), { handled: true, tap: false });
});

test("terminal touchmove shield prevents single-finger browser scroll/pull-to-refresh outside overlays", () => {
  assert.equal(shouldPreventTerminalTouchMove(1, false), true);
  assert.equal(shouldPreventTerminalTouchMove(1, true), false);
  assert.equal(shouldPreventTerminalTouchMove(2, false), false);
  assert.equal(shouldPreventTerminalTouchMove(0, false), false);
});
