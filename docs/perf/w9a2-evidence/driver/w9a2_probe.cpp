// TEMPORARY W9-A2 probe. Never committed to product code: linked only into a local wasm build to attribute heap use.
#include "daw/audio_core.h"
#include "../src/audio_core_internal.h"

#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <malloc.h>
#include <new>
#include <unistd.h>

namespace core_internal = daw::audio_core_internal;

namespace {
struct Entry { uint32_t ptr, size, phase, freed; };
constexpr uint32_t kMax = 16384;
constexpr uint32_t kMinLogged = 1024;
Entry g_log[kMax];
uint32_t g_count = 0;
uint32_t g_phase = 0;
uint32_t g_small_bytes[64];
uint32_t g_small_count[64];

void *track(std::size_t bytes) {
  void *p = std::malloc(bytes == 0 ? 1 : bytes);
  if (p == nullptr) return nullptr;
  if (bytes >= kMinLogged && g_count < kMax) g_log[g_count++] = Entry{static_cast<uint32_t>(reinterpret_cast<uintptr_t>(p)), static_cast<uint32_t>(bytes), g_phase, 0};
  else if (g_phase < 64) { g_small_bytes[g_phase] += static_cast<uint32_t>(bytes); ++g_small_count[g_phase]; }
  return p;
}
void untrack(void *p) {
  if (p == nullptr) return;
  const uint32_t a = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(p));
  for (uint32_t i = g_count; i-- > 0;) if (g_log[i].ptr == a && g_log[i].freed == 0) { g_log[i].freed = g_phase + 1; break; }
  std::free(p);
}

struct Member { const char *name; uint32_t offset; uint32_t size; };
#define M(member) Member{#member, static_cast<uint32_t>(offsetof(core_internal::Core, member)), static_cast<uint32_t>(sizeof(core_internal::Core::member))}
#pragma clang diagnostic ignored "-Winvalid-offsetof"
const Member kMembers[] = {
  M(instrument_runtime), M(limiter_histories), M(eq_histories), M(graph_slots),
  M(autofilter_histories), M(instrument_config_slots), M(modulation_histories), M(saturator_histories),
  M(gate_histories), M(compressor_histories), M(lofi_histories), M(utility_histories), M(processor_overrides),
  M(sample_source_tables), M(event_parameter_values), M(resolved_parameter_values), M(override_parameter_values),
  M(reverb_histories), M(granular_windows), M(sinc_kernels), M(delay_histories), M(assets), M(paged_slots),
  M(graph_tap_histories), M(device_tap), M(meter), M(active_events), M(node_slots), M(processor_slots),
};
}  // namespace

void *operator new(std::size_t n) { void *p = track(n); if (p == nullptr) std::abort(); return p; }
void *operator new[](std::size_t n) { void *p = track(n); if (p == nullptr) std::abort(); return p; }
void *operator new(std::size_t n, const std::nothrow_t &) noexcept { return track(n); }
void *operator new[](std::size_t n, const std::nothrow_t &) noexcept { return track(n); }
void operator delete(void *p) noexcept { untrack(p); }
void operator delete[](void *p) noexcept { untrack(p); }
void operator delete(void *p, std::size_t) noexcept { untrack(p); }
void operator delete[](void *p, std::size_t) noexcept { untrack(p); }

extern "C" {
__attribute__((used)) void w9_set_phase(uint32_t phase) { g_phase = phase; }
__attribute__((used)) uint32_t w9_log_ptr() { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(g_log)); }
__attribute__((used)) uint32_t w9_log_count() { return g_count; }
__attribute__((used)) uint32_t w9_small_ptr(uint32_t which) { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(which == 0 ? g_small_bytes : g_small_count)); }
// [in-use bytes, arena bytes, sbrk top, sizeof(Core)]
__attribute__((used)) void w9_stats(uint32_t *out) {
  const struct mallinfo info = mallinfo();
  out[0] = static_cast<uint32_t>(info.uordblks);
  out[1] = static_cast<uint32_t>(info.arena);
  out[2] = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(sbrk(0)));
  out[3] = static_cast<uint32_t>(sizeof(core_internal::Core));
}
__attribute__((used)) uint32_t w9_member_count() { return sizeof(kMembers) / sizeof(kMembers[0]); }
__attribute__((used)) const char *w9_member_name(uint32_t i) { return kMembers[i].name; }
__attribute__((used)) uint32_t w9_member_offset(uint32_t i) { return kMembers[i].offset; }
__attribute__((used)) uint32_t w9_member_size(uint32_t i) { return kMembers[i].size; }
}
