import { expect, test } from "bun:test";
import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine";
import { createSpectrumFrameDelivery } from "./spectrum-frame-delivery";

const frame = (value: number): SpectrumFrame => ({
  data: new Float32Array([value]),
  sampleRate: 44100,
});

type Listener = (value: SpectrumFrame | null) => void;

const harness = (nativePrepared: () => boolean = () => false) => {
  const callbacks = new Map<number, () => void>();
  const cancelled: number[] = [];
  const delivered: Array<SpectrumFrame | null> = [];
  let nextId = 0;
  let nativeListener: Listener | undefined;
  let browserListener: Listener | undefined;
  let released = { native: false, browser: false };

  const release = createSpectrumFrameDelivery({
    isNativePrepared: nativePrepared,
    subscribeNative: (listener) => {
      nativeListener = listener;

      return () => { released = { ...released, native: true }; };
    },
    subscribeBrowser: (listener) => {
      browserListener = listener;

      return () => { released = { ...released, browser: true }; };
    },
    scheduler: {
      request: (callback) => {
        nextId += 1;
        callbacks.set(nextId, callback);

        return nextId;
      },
      cancel: (id) => {
        cancelled.push(id);
        callbacks.delete(id);
      },
    },
    deliver: (value) => delivered.push(value),
  });

  const runNextFrame = () => {
    const [id, callback] = [...callbacks][0] ?? [];

    if (id === undefined || !callback) return;
    callbacks.delete(id);
    callback();
  };

  return {
    release,
    runNextFrame,
    delivered,
    cancelled,
    pendingFrames: () => callbacks.size,
    native: (value: SpectrumFrame | null) => nativeListener?.(value),
    browser: (value: SpectrumFrame | null) => browserListener?.(value),
    released: () => released,
  };
};

test("requests nothing from the scheduler until a frame arrives", () => {
  const delivery = harness();

  expect(delivery.pendingFrames()).toBe(0);
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([]);
  delivery.release();
});

test("coalesces pushed browser frames to the latest, one delivery per animation frame", () => {
  const delivery = harness();

  delivery.browser(frame(1));
  delivery.browser(frame(2));
  delivery.browser(frame(3));
  expect(delivery.pendingFrames()).toBe(1);
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([frame(3)]);
  expect(delivery.pendingFrames()).toBe(0);

  delivery.browser(frame(4));
  expect(delivery.pendingFrames()).toBe(1);
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([frame(3), frame(4)]);
  delivery.release();
});

test("a cleared display reaches the listener the same way a frame does", () => {
  const delivery = harness();

  delivery.browser(frame(1));
  delivery.browser(null);
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([null]);
  delivery.release();
});

test("coalesces native frames and cancels the pending delivery on cleanup", () => {
  const delivery = harness(() => true);

  delivery.native(frame(1));
  delivery.native(frame(2));
  expect(delivery.pendingFrames()).toBe(1);
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([frame(2)]);

  delivery.native(frame(3));
  delivery.release();
  expect(delivery.cancelled).toEqual([2]);
  expect(delivery.pendingFrames()).toBe(0);
  expect(delivery.released()).toEqual({ native: true, browser: true });
  delivery.native(frame(4));
  expect(delivery.pendingFrames()).toBe(0);
  expect(delivery.delivered).toEqual([frame(2)]);
});

test("the native host wins while a native session is prepared, and the browser frame it held back never lands", () => {
  let nativePrepared = false;
  const delivery = harness(() => nativePrepared);

  delivery.browser(frame(5));
  nativePrepared = true;
  delivery.browser(frame(6));
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([]);

  delivery.native(frame(7));
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([frame(7)]);

  nativePrepared = false;
  delivery.native(frame(8));
  expect(delivery.pendingFrames()).toBe(0);
  delivery.browser(frame(9));
  delivery.runNextFrame();
  expect(delivery.delivered).toEqual([frame(7), frame(9)]);
  delivery.release();
});
