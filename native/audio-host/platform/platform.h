#pragma once

#include <fcntl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <unistd.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <limits>

// The operating-system calls the host makes outside the audio device: process, memory mapping,
// memory locking and the control-thread wake. POSIX (macOS) is the only implementation.
namespace daw::audio_host_macos::platform {

inline int CurrentProcessId() { return getpid(); }

inline bool DisableCoreDumps() {
  const rlimit limit{.rlim_cur = 0, .rlim_max = 0};
  return setrlimit(RLIMIT_CORE, &limit) == 0;
}

inline std::uint64_t PhysicalMemoryBytes() {
  std::uint64_t bytes = 0;
  std::size_t size = sizeof(bytes);
  return sysctlbyname("hw.memsize", &bytes, &size, nullptr, 0) == 0 ? bytes : 0;
}

inline std::size_t PageSize() { return static_cast<std::size_t>(getpagesize()); }

inline bool LockMemory(void* address, const std::size_t bytes) { return mlock(address, bytes) == 0; }
inline void UnlockMemory(void* address, const std::size_t bytes) { munlock(address, bytes); }
inline void PrefetchMemory(void* address, const std::size_t bytes) { static_cast<void>(madvise(address, bytes, MADV_WILLNEED)); }

// An unlinked temporary file mapped shared and read-write.
class SharedMapping {
 public:
  SharedMapping() = default;
  SharedMapping(const SharedMapping&) = delete;
  SharedMapping& operator=(const SharedMapping&) = delete;
  ~SharedMapping() {
    if (address_ != MAP_FAILED) munmap(address_, byte_length_);
    if (file_descriptor_ >= 0) close(file_descriptor_);
  }

  bool Allocate(const std::size_t byte_length) {
    char template_path[] = "/tmp/daw-native-asset-XXXXXX";
    const int file_descriptor = mkstemp(template_path);
    if (file_descriptor < 0) return false;
    unlink(template_path);
    if (byte_length > static_cast<std::size_t>(std::numeric_limits<off_t>::max())
      || ftruncate(file_descriptor, static_cast<off_t>(byte_length)) != 0) {
      close(file_descriptor);
      return false;
    }
    void* address = mmap(nullptr, byte_length, PROT_READ | PROT_WRITE, MAP_SHARED, file_descriptor, 0);
    if (address == MAP_FAILED) {
      close(file_descriptor);
      return false;
    }
    file_descriptor_ = file_descriptor;
    address_ = address;
    byte_length_ = byte_length;
    return true;
  }

  void* data() const { return address_; }
  std::size_t size() const { return byte_length_; }

 private:
  int file_descriptor_ = -1;
  void* address_ = MAP_FAILED;
  std::size_t byte_length_ = 0;
};

// Lets a non-realtime thread wake the control loop that polls Descriptor().
class WakePipe {
 public:
  WakePipe() {
    if (pipe(descriptors_.data()) != 0) {
      descriptors_.fill(-1);
      return;
    }
    bool ready = true;
    for (const auto descriptor : descriptors_) {
      ready = fcntl(descriptor, F_SETFL, O_NONBLOCK) == 0 && ready;
      ready = fcntl(descriptor, F_SETFD, FD_CLOEXEC) == 0 && ready;
    }
    if (!ready) Close();
  }
  WakePipe(const WakePipe&) = delete;
  WakePipe& operator=(const WakePipe&) = delete;
  ~WakePipe() { Close(); }

  bool Open() const { return descriptors_[0] >= 0; }
  int Descriptor() const { return descriptors_[0]; }

  void Signal() const {
    if (descriptors_[1] < 0) return;
    const std::uint8_t wake = 1;
    static_cast<void>(write(descriptors_[1], &wake, sizeof(wake)));
  }

  void Drain() const {
    std::array<std::uint8_t, 256> pending{};
    while (read(descriptors_[0], pending.data(), pending.size()) > 0) {}
  }

  void Close() {
    for (auto& descriptor : descriptors_) {
      if (descriptor >= 0) close(descriptor);
      descriptor = -1;
    }
  }

 private:
  std::array<int, 2> descriptors_{-1, -1};
};

}  // namespace daw::audio_host_macos::platform
