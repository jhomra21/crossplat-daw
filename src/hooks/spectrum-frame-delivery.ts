import type { SpectrumFrame } from "@daw-browser/audio-engine/audio-engine";

type SpectrumFrameScheduler = {
  request: (callback: () => void) => number;
  cancel: (id: number) => void;
};

type SpectrumFrameDeliveryOptions = {
  isNativePrepared: () => boolean;
  subscribeNative: (listener: (frame: SpectrumFrame | null) => void) => () => void;
  subscribeBrowser: (listener: (frame: SpectrumFrame | null) => void) => () => void;
  scheduler: SpectrumFrameScheduler;
  deliver: (frame: SpectrumFrame | null) => void;
};

// Both engines push frames. The newest waits for the next animation frame, so nothing is requested while none is pending,
// and the engine that is not playing now is not heard.
export const createSpectrumFrameDelivery = ({
  isNativePrepared,
  subscribeNative,
  subscribeBrowser,
  scheduler,
  deliver,
}: SpectrumFrameDeliveryOptions) => {
  let pending: { frame: SpectrumFrame | null; native: boolean } | undefined;
  let deliveryFrame: number | null = null;
  let released = false;

  function deliverPending() {
    deliveryFrame = null;
    const latest = pending;
    pending = undefined;

    if (released || !latest || latest.native !== isNativePrepared()) return;
    deliver(latest.frame);
  }

  const receive = (native: boolean) => (frame: SpectrumFrame | null) => {
    if (released || native !== isNativePrepared()) return;
    pending = { frame, native };
    deliveryFrame ??= scheduler.request(deliverPending);
  };

  const unsubscribeNative = subscribeNative(receive(true));
  const unsubscribeBrowser = subscribeBrowser(receive(false));

  return () => {
    if (released) return;
    released = true;
    unsubscribeNative();
    unsubscribeBrowser();

    if (deliveryFrame !== null) scheduler.cancel(deliveryFrame);
    deliveryFrame = null;
    pending = undefined;
  };
};
