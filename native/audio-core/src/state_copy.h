#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <new>
#include <type_traits>
#include <utility>

namespace daw::audio_core {

// A second state of the core: the bytes of what lies in the core itself, and copies of the objects its slots own. A copied object
// shares what it points to with its original, so it is freed without its destructor. The memory stays for the next save, which the
// audio thread makes every second: only what has another size by then is allocated again.
struct SecondState {
  SecondState() = default;
  SecondState(const SecondState &) = delete;
  SecondState &operator=(const SecondState &) = delete;
  ~SecondState() { trim(0); }

  // False when the heap has no room.
  bool make_room(std::size_t size, std::size_t count) {
    if (size != byte_count) {
      bytes.reset();
      bytes.reset(new (std::nothrow) std::byte[size]);
      byte_count = bytes ? size : 0;
    }
    trim(count);
    if (count > capacity) {
      std::unique_ptr<Object[]> more(new (std::nothrow) Object[count]);
      if (!more) return false;
      std::copy_n(objects.get(), object_count, more.get());
      objects = std::move(more);
      capacity = count;
    }
    return bytes != nullptr;
  }

  struct Object { void *memory = nullptr; std::size_t size = 0; std::size_t alignment = 0; };

  // Memory for object `index`: what it had if that fits exactly.
  void *object(std::size_t index, std::size_t size, std::size_t alignment) {
    if (index == object_count) objects[object_count++] = {};
    Object &object = objects[index];
    if (object.size == size && object.alignment == alignment) return object.memory;
    release(object);
    void *memory = alignment > __STDCPP_DEFAULT_NEW_ALIGNMENT__
      ? ::operator new(size, std::align_val_t{alignment}, std::nothrow) : ::operator new(size, std::nothrow);
    if (memory != nullptr) object = {.memory = memory, .size = size, .alignment = alignment};
    return memory;
  }

  std::unique_ptr<std::byte[]> bytes{};
  std::size_t byte_count = 0;
  std::unique_ptr<Object[]> objects{};
  std::size_t object_count = 0;
  std::size_t capacity = 0;
  uint32_t frames = 0;
  // A state is saved here. Without one the memory only waits for the next.
  bool held = false;

 private:
  // As the slot would free it: the two exchange their objects.
  static void release(Object &object) {
    if (object.alignment > __STDCPP_DEFAULT_NEW_ALIGNMENT__) ::operator delete(object.memory, std::align_val_t{object.alignment});
    else ::operator delete(object.memory);
    object = {};
  }

  void trim(std::size_t count) { while (object_count > count) release(objects[--object_count]); }
};

// Saves the state of the core to a second one, or exchanges the two. The same walk over the state measures it, saves it and swaps
// it, so the three always agree.
class StateCopy {
 public:
  enum class Mode { kMeasure, kSave, kSwap };

  explicit StateCopy() : mode_(Mode::kMeasure) {}
  StateCopy(Mode mode, SecondState &second) : mode_(mode), second_(&second), buffer_(second.bytes.get()) {}

  std::size_t size() const { return size_; }
  std::size_t object_count() const { return object_count_; }
  // False when the heap had no room for an object.
  bool complete() const { return complete_; }

  void bytes(void *state, std::size_t count) {
    if (mode_ == Mode::kSave) std::memcpy(buffer_ + size_, state, count);
    if (mode_ == Mode::kSwap) exchange(buffer_ + size_, static_cast<std::byte *>(state), count);
    size_ += count;
  }

  // An object a slot owns. A swap exchanges the pointers, whatever the size of the object.
  template <typename Slots>
  void slot(Slots &slots, std::size_t index) {
    using T = std::remove_pointer_t<decltype(slots.find(index))>;
    if (mode_ == Mode::kSave) {
      void *copy = second_->object(object_count_, sizeof(T), alignof(T));
      complete_ = complete_ && copy != nullptr;
      if (!complete_) return;
      const T &object = *slots.find(index);
      if constexpr (requires { object.save_to(copy); }) object.save_to(copy);
      else std::memcpy(copy, static_cast<const void *>(&object), sizeof(T));
    }
    if (mode_ == Mode::kSwap) {
      void *&held = second_->objects[object_count_].memory;
      held = slots.exchange(index, static_cast<T *>(held));
    }
    ++object_count_;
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
  static void exchange(std::byte *left, std::byte *right, std::size_t count) {
    std::byte held[4096];
    for (std::size_t done = 0; done < count; done += sizeof(held)) {
      const std::size_t part = std::min(sizeof(held), count - done);
      std::memcpy(held, left + done, part);
      std::memcpy(left + done, right + done, part);
      std::memcpy(right + done, held, part);
    }
  }

  Mode mode_;
  SecondState *second_ = nullptr;
  std::byte *buffer_ = nullptr;
  std::size_t size_ = 0;
  std::size_t object_count_ = 0;
  bool complete_ = true;
};

}  // namespace daw::audio_core
