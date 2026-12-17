import { expect, test } from "bun:test";
import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine";
import { createSpectrumFrameDelivery } from "./spectrum-frame-delivery";

const frame = (value: number): SpectrumFrame => ({
  data: new Float32Array([value]),
  sampleRate: 44100,
});

test("coalesces native frames and cancels pending delivery on cleanup", () => {
  const callbacks: Array<() => void> = [];
  const cancelled: number[] = [];
  const delivered: Array<SpectrumFrame | null> = [];
  const nativePrepared = true;
  let nativeListener: ((value: SpectrumFrame | null) => void) | undefined;
  let nextId = 0;

  const unsubscribe = createSpectrumFrameDelivery({
    isNativePrepared: () => nativePrepared,
    subscribeNative: (listener) => {
      nativeListener = listener;

      return () => {
        nativeListener = undefined;
      };
    },
    hasBrowserSource: () => true,
    subscribeBrowserSource: () => () => undefined,
    readBrowserFrame: () => null,
    scheduler: {
      request: (callback) => {
        callbacks.push(callback);
        nextId += 1;

        return nextId;
      },
      cancel: (id) => cancelled.push(id),
    },
    deliver: (value) => delivered.push(value),
  });

  nativeListener?.(frame(1));
  nativeListener?.(frame(2));
  expect(callbacks).toHaveLength(1);
  callbacks.shift()?.();
  expect(delivered).toEqual([frame(2)]);

  nativeListener?.(frame(3));
  unsubscribe();
  expect(cancelled).toEqual([2]);
  callbacks.shift()?.();
  expect(delivered).toEqual([frame(2)]);
});

test("owns one browser sampling frame and cancels it on native takeover", () => {
  const callbacks: Array<() => void> = [];
  const cancelled: number[] = [];
  const delivered: Array<SpectrumFrame | null> = [];
  let nativePrepared = false;
  let nativeListener: ((value: SpectrumFrame | null) => void) | undefined;

  const unsubscribe = createSpectrumFrameDelivery({
    isNativePrepared: () => nativePrepared,
    subscribeNative: (listener) => {
      nativeListener = listener;

      return () => {
        nativeListener = undefined;
      };
    },
    hasBrowserSource: () => true,
    subscribeBrowserSource: () => () => undefined,
    readBrowserFrame: () => frame(4),
    scheduler: {
      request: (callback) => {
        callbacks.push(callback);

        return callbacks.length;
      },
      cancel: (id) => cancelled.push(id),
    },
    deliver: (value) => delivered.push(value),
  });

  expect(callbacks).toHaveLength(1);
  nativePrepared = true;
  nativeListener?.(frame(5));
  expect(cancelled).toEqual([1]);
  expect(callbacks).toHaveLength(2);
  callbacks.shift()?.();
  expect(delivered).toEqual([]);
  callbacks.shift()?.();
  expect(delivered).toEqual([frame(5)]);
  unsubscribe();
});

test("requests no browser frame without a source, starts when one appears and stops, clearing the display, when it goes", () => {
  const callbacks: Array<() => void> = [];
  const delivered: Array<SpectrumFrame | null> = [];
  const cancelled: number[] = [];
  let hasSource = false;
  let sourceChanged = () => {};
  let reads = 0;

  const unsubscribe = createSpectrumFrameDelivery({
    isNativePrepared: () => false,
    subscribeNative: () => () => undefined,
    hasBrowserSource: () => hasSource,
    subscribeBrowserSource: (listener) => {
      sourceChanged = listener;

      return () => {
        sourceChanged = () => {};
      };
    },
    readBrowserFrame: () => {
      reads += 1;

      return frame(7);
    },
    scheduler: {
      request: (callback) => callbacks.push(callback),
      cancel: (id) => cancelled.push(id),
    },
    deliver: (value) => delivered.push(value),
  });

  expect(callbacks).toHaveLength(0);

  hasSource = true;
  sourceChanged();
  sourceChanged();
  expect(callbacks).toHaveLength(1);
  callbacks.shift()?.();
  expect(delivered).toEqual([frame(7)]);
  expect(callbacks).toHaveLength(1);

  hasSource = false;
  sourceChanged();
  expect(cancelled).toEqual([1]);
  expect(delivered).toEqual([frame(7), null]);

  hasSource = true;
  unsubscribe();
  sourceChanged();
  expect(reads).toBe(1);
  expect(callbacks).toHaveLength(1);
});
