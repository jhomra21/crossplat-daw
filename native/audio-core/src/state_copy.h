#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace daw::audio_core {

// Copies state to a buffer, or exchanges the two. The same walk over the state measures it, saves it and swaps it, so the three
// always agree.
class StateCopy {
 public:
  enum class Mode { kMeasure, kSave, kSwap };

  StateCopy(Mode mode, std::byte *buffer) : mode_(mode), buffer_(buffer) {}

  std::size_t size() const { return size_; }

  void bytes(void *state, std::size_t count) {
    if (mode_ == Mode::kSave) std::memcpy(buffer_ + size_, state, count);
    if (mode_ == Mode::kSwap) std::swap_ranges(buffer_ + size_, buffer_ + size_ + count, static_cast<std::byte *>(state));
    size_ += count;
  }

  // The bytes of the object itself. What it points to must stay allocated where it is for as long as the buffer is used.
  template <typename T>
  void object(T &state) { bytes(static_cast<void *>(&state), sizeof(T)); }

  // The rows a ring writes over the `frames` frames after the save: `width` values per frame, from frame `at` on. Both states
  // move on in the ring after that, so a swap takes the rows the save noted.
  template <typename T>
  void ring(T *samples, uint32_t capacity, uint32_t width, uint64_t at, uint32_t frames) {
    if (mode_ == Mode::kSave) std::memcpy(buffer_ + size_, &at, sizeof(at));
    if (mode_ == Mode::kSwap) std::memcpy(&at, buffer_ + size_, sizeof(at));
    size_ += sizeof(at);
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
