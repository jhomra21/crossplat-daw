#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace daw::audio_core {

// Copies state to a buffer or back. The same walk over the state measures it, saves it and restores it, so the three always agree.
class StateCopy {
 public:
  enum class Mode { kMeasure, kSave, kRestore };

  StateCopy(Mode mode, std::byte *buffer) : mode_(mode), buffer_(buffer) {}

  std::size_t size() const { return size_; }

  void bytes(void *state, std::size_t count) {
    if (mode_ == Mode::kSave) std::memcpy(buffer_ + size_, state, count);
    if (mode_ == Mode::kRestore) std::memcpy(state, buffer_ + size_, count);
    size_ += count;
  }

  // The bytes of the object itself. What it points to must stay allocated where it is between the save and the restore.
  template <typename T>
  void object(T &state) { bytes(static_cast<void *>(&state), sizeof(T)); }

  // The rows a ring writes over its next `frames` frames: `width` values per frame, from frame `at` on.
  template <typename T>
  void ring(T *samples, uint32_t capacity, uint32_t width, uint64_t at, uint32_t frames) {
    const uint32_t count = std::min(frames, capacity);
    const uint32_t first = static_cast<uint32_t>(at & (capacity - 1U));
    const uint32_t before_wrap = std::min(count, capacity - first);
    bytes(samples + static_cast<std::size_t>(first) * width, static_cast<std::size_t>(before_wrap) * width * sizeof(T));
    bytes(samples, static_cast<std::size_t>(count - before_wrap) * width * sizeof(T));
  }

 private:
  Mode mode_;
  std::byte *buffer_;
  std::size_t size_ = 0;
};

}  // namespace daw::audio_core
