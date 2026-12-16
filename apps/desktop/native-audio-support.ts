// The one gate for the native audio host, the native VST3 scanner and the preload audioHost surface.
export const nativeAudioSupported = (
  platform: string = process.platform,
  architecture: string = process.arch,
) => platform === "darwin" && architecture === "arm64"
