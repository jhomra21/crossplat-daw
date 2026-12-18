#pragma once
#include "daw/audio_core.h"

#include <atomic>
#include <cstdint>

// The spectrum tap hands the host the output stage of one selected node, with no copy: the planes the callback already
// rendered, valid until the next process call. The host's spectrum meter reads them from the thread that processes. An
// unselected core pays one atomic load a block.
namespace daw::audio_core_internal {

struct SpectrumTap {
  // Control thread writes, callback reads.
  std::atomic<uint64_t> selected_node{0};
  daw_audio_spectrum_tap_block block{};
};

}  // namespace daw::audio_core_internal
