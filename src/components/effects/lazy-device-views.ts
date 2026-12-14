import { lazy } from "solid-js";

// The device views are the largest block of UI code and none of them render until a device is on a chain, so they load through the panel that mounts them.
export const Delay = lazy(() => import("~/components/effects/Delay"));
export const Compressor = lazy(() => import("~/components/effects/Compressor"));
export const Eq = lazy(() => import("~/components/effects/Eq"));
export const Reverb = lazy(() => import("~/components/effects/Reverb"));
export const Saturator = lazy(() => import("~/components/effects/Saturator"));
export const Utility = lazy(() => import("~/components/effects/Utility"));
export const Gate = lazy(() => import("~/components/effects/Gate"));
export const Limiter = lazy(() => import("~/components/effects/Limiter"));
export const LoFi = lazy(() => import("~/components/effects/LoFi"));
export const AutoFilter = lazy(() => import("~/components/effects/AutoFilter"));
export const AutoPan = lazy(() => import("~/components/effects/AutoPan"));
export const Chorus = lazy(() => import("~/components/effects/Chorus"));
export const Ensemble = lazy(() => import("~/components/effects/Ensemble"));
export const Flanger = lazy(() => import("~/components/effects/Flanger"));
export const Phaser = lazy(() => import("~/components/effects/Phaser"));
export const Tremolo = lazy(() => import("~/components/effects/Tremolo"));
export const Spectral = lazy(() => import("~/components/effects/Spectral"));
export const Spectrum = lazy(() => import("~/components/effects/Spectrum"));
export const Arpeggiator = lazy(() => import("~/components/effects/Arpeggiator"));
export const Synth = lazy(() => import("~/components/effects/Synth"));
export const DrumRack = lazy(() => import("~/components/effects/DrumRack"));
export const Sampler = lazy(() => import("~/components/effects/Sampler"));
export const Granular = lazy(() => import("~/components/effects/Granular"));

const deviceViews = [Delay, Compressor, Eq, Reverb, Saturator, Utility, Gate, Limiter, LoFi, AutoFilter, AutoPan, Chorus, Ensemble, Flanger, Phaser, Tremolo, Spectral, Spectrum, Arpeggiator, Synth, DrumRack, Sampler, Granular];

// Starts every device view's chunk download; call it once the editor is idle so the first device opened has no wait.
export const preloadDeviceViews = () => Promise.all(deviceViews.map((view) => view.preload()));
