#pragma once

#include "daw/audio_core.h"
#include "daw/spectrum_meter.h"

#include <cstdint>

namespace daw::audio_core {

inline constexpr uint32_t kSpectrumAnalysesPerSecond = 30;

// Runs a SpectrumMeter on a core's spectrum tap for a host that processes and analyses on one thread (the browser worklet):
// each block is pushed, an analysis starts once a thirtieth of a second of audio has passed since the last one began, and
// every Poll advances the running analysis by a bounded number of butterflies so one quantum never carries a whole FFT.
class SpectrumPoller {
 public:
  [[nodiscard]] uint64_t NodeId() const noexcept { return node_id_; }
  [[nodiscard]] const SpectrumMeter &Meter() const noexcept { return meter_; }

  // False for a block size that is not a power of two in 2..kMaximumSpectrumFftSize. A different node restarts the meter.
  bool Select(const uint64_t node_id, const uint32_t block_size, const SpectrumChannel channel) {
    if ((block_size & (block_size - 1U)) != 0U || block_size < 2U || block_size > kMaximumSpectrumFftSize
      || channel > SpectrumChannel::kRight) return false;
    if (node_id != node_id_) {
      meter_.Reset();
      elapsed_frames_ = 0;
      node_id_ = node_id;
    }
    meter_.Configure(block_size, channel);
    return true;
  }

  // Call after the core processed a block. True when an analysis completed in this call; Meter() then holds its levels.
  bool Poll(const daw_audio_spectrum_tap_block &tap, const uint32_t max_butterflies) {
    if (node_id_ == 0 || tap.node_id != node_id_ || tap.frame_count == 0) return false;
    meter_.Push(tap.planes[0], tap.planes[1], tap.frame_count);
    elapsed_frames_ += tap.frame_count;
    if (!meter_.Running() && elapsed_frames_ >= tap.sample_rate_hz / kSpectrumAnalysesPerSecond) {
      meter_.Begin(elapsed_frames_, tap.sample_rate_hz);
      elapsed_frames_ = 0;
    }
    return meter_.Advance(max_butterflies);
  }

 private:
  SpectrumMeter meter_;
  uint64_t node_id_ = 0;
  uint64_t elapsed_frames_ = 0;
};

}  // namespace daw::audio_core
