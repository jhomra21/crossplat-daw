#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace daw::audio_host_macos {

class AudioHost;

// One implementation is linked per platform: backends/coreaudio/ today. A backend delivers
// device callbacks to AudioHost::ProcessPlanar, ProcessRecordingPlanar and RecordOutputCallback,
// and reports a lost device through NotifyDeviceLost.
enum class DeviceRole {
  kOutput,
  kRecordingInput,
};

struct AudioDevice {
  std::string uid;
  std::string name;
  std::uint32_t input_channels;
  std::uint32_t output_channels;
  std::uint32_t nominal_sample_rate_hz;
  std::uint32_t maximum_frames_per_block;
  bool available;
};

std::vector<AudioDevice> EnumerateDevices();
std::optional<AudioDevice> SelectOutputDevice(std::optional<std::string_view> preferred_uid);
std::optional<AudioDevice> SelectInputDevice(std::optional<std::string_view> preferred_uid);
bool StartOutputDevice(
  std::string_view uid,
  std::uint32_t sample_rate_hz,
  std::uint32_t channel_count,
  AudioHost* host,
  void** session);
bool StartInputDevice(
  std::string_view uid,
  std::uint32_t sample_rate_hz,
  std::uint32_t channel_count,
  AudioHost* host,
  void** session);
void StopDevice(void* session);

}  // namespace daw::audio_host_macos
