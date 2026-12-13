// Spectral storage is allocated by prepare for the spectral processors a graph uses, not reserved in Core. These tests
// pin the lifecycle of that storage: what a typical and a maximum graph hold, when grown storage reaches the callback,
// when retired storage is freed, and that a prepare that fails part-way leaves the previous graph and heap as they were.
// The global allocation functions are replaced, so the tests see every spectral block and any allocation the callback makes.
#include "daw/audio_core.h"
#include "../src/audio_core_internal.h"

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

namespace {

namespace core_internal = daw::audio_core_internal;
using SpectralInput = core_internal::Core::SpectralInputHistory;

constexpr std::size_t kHistoryBytes = sizeof(core_internal::SpectralHistory);
constexpr std::size_t kInputBytes = sizeof(SpectralInput);
constexpr std::size_t kUnitBytes = kHistoryBytes + kInputBytes;
constexpr std::size_t kTrackedBytes = 64u * 1024u;
constexpr std::size_t kMaximumTracked = 512;
constexpr uint32_t kBlockFrames = 128;
constexpr uint32_t kMaximumSpectral = DAW_AUDIO_CORE_MAX_PROCESSORS_PER_NODE;

struct Tracked {
  void *block;
  std::size_t bytes;
};

// Heap state. Blocks of at least 64 KiB are tracked so the tests can ask how many spectral bytes are live.
std::array<Tracked, kMaximumTracked> g_tracked{};
std::size_t g_tracked_count = 0;
// In the callback, no allocation and no free is allowed; every attempt is counted.
bool g_in_callback = false;
std::size_t g_callback_heap_events = 0;
// Allocations of the two spectral block sizes that may still succeed; SIZE_MAX means no limit.
std::size_t g_spectral_allocations_left = SIZE_MAX;

bool is_spectral(const std::size_t bytes) { return bytes == kHistoryBytes || bytes == kInputBytes; }

void *allocate(const std::size_t bytes, const bool may_fail) {
  if (g_in_callback) ++g_callback_heap_events;
  if (may_fail && is_spectral(bytes)) {
    if (g_spectral_allocations_left == 0) return nullptr;
    if (g_spectral_allocations_left != SIZE_MAX) --g_spectral_allocations_left;
  }
  void *block = std::malloc(bytes == 0 ? 1 : bytes);
  if (block == nullptr) std::abort();
  if (bytes >= kTrackedBytes) {
    if (g_tracked_count == g_tracked.size()) std::abort();
    g_tracked[g_tracked_count++] = Tracked{block, bytes};
  }
  return block;
}

void release(void *block) noexcept {
  if (block == nullptr) return;
  if (g_in_callback) ++g_callback_heap_events;
  for (std::size_t index = 0; index < g_tracked_count; ++index) {
    if (g_tracked[index].block != block) continue;
    g_tracked[index] = g_tracked[--g_tracked_count];
    break;
  }
  std::free(block);
}

std::size_t live_spectral_bytes() {
  std::size_t total = 0;
  for (std::size_t index = 0; index < g_tracked_count; ++index) {
    if (is_spectral(g_tracked[index].bytes)) total += g_tracked[index].bytes;
  }
  return total;
}

}  // namespace

void *operator new(std::size_t bytes) { return allocate(bytes, false); }
void *operator new[](std::size_t bytes) { return allocate(bytes, false); }
void *operator new(std::size_t bytes, const std::nothrow_t &) noexcept { return allocate(bytes, true); }
void *operator new[](std::size_t bytes, const std::nothrow_t &) noexcept { return allocate(bytes, true); }
void operator delete(void *block) noexcept { release(block); }
void operator delete[](void *block) noexcept { release(block); }
void operator delete(void *block, std::size_t) noexcept { release(block); }
void operator delete[](void *block, std::size_t) noexcept { release(block); }

namespace {

int g_failures = 0;

void check(const bool ok, const char *what, const int line) {
  if (ok) return;
  ++g_failures;
  std::fprintf(stderr, "FAIL line %d: %s\n", line, what);
}
#define CHECK(condition) check((condition), #condition, __LINE__)

void write_u32(uint8_t *bytes, const uint32_t offset, const uint32_t value) {
  for (uint32_t byte = 0; byte < 4; ++byte) bytes[offset + byte] = static_cast<uint8_t>(value >> (8u * byte));
}

void write_f32(uint8_t *bytes, const uint32_t offset, const float value) {
  uint32_t bits = 0;
  std::memcpy(&bits, &value, sizeof(bits));
  write_u32(bytes, offset, bits);
}

std::array<uint8_t, 64> freeze_state() {
  std::array<uint8_t, 64> state{};
  uint8_t *out = state.data();
  write_u32(out, 0, 1); write_u32(out, 4, 512); write_u32(out, 8, 4); write_u32(out, 12, DAW_AUDIO_SPECTRAL_MODE_FREEZE);
  write_f32(out, 16, 1.0F); write_f32(out, 20, -60.0F); write_f32(out, 24, 1.0F); write_f32(out, 28, 20.0F);
  write_f32(out, 32, 1.0F); write_f32(out, 36, 2.0F); write_f32(out, 40, 0.5F); write_f32(out, 44, 0.25F);
  write_f32(out, 48, 0.5F); write_f32(out, 52, 1.0F); write_f32(out, 56, 1.0F); write_f32(out, 60, -30.0F);
  return state;
}

// One master with two sources and N spectral processors in one chain. The master reports the latency of its chain.
struct Rig {
  daw_audio_core_handle core = 0;
  std::array<daw_audio_graph_node_descriptor, 3> nodes{{
    {.id = 1, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0},
    {.id = 2, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 1, .latency_frames = 0},
    {.id = 3, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0},
  }};
  std::array<daw_audio_graph_edge_descriptor, 2> edges{{
    {.id = 1, .from_node_id = 1, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
    {.id = 2, .from_node_id = 2, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
  }};
  std::array<uint8_t, 64> state = freeze_state();
  uint32_t published = 0;
  uint32_t next_revision = 1;
  uint64_t frames_rendered = 0;
  uint32_t transport_epoch = 0;
  std::vector<float> checksum_trail;

  Rig() {
    const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = 1024,
      .max_channels = 2, .max_assets = 1, .sample_rate_hz = 48000};
    CHECK(daw_audio_core_create(&config, &core) == DAW_AUDIO_CORE_OK);
  }
  ~Rig() { daw_audio_core_destroy(core); }
  Rig(const Rig &) = delete;
  Rig &operator=(const Rig &) = delete;

  // Prepares revision next_revision with spectral processors first_id .. first_id + count - 1. Returns the result.
  daw_audio_core_result prepare(const uint32_t first_id, const uint32_t count) {
    std::vector<daw_audio_processor_descriptor> processors(count);
    for (uint32_t index = 0; index < count; ++index) {
      processors[index] = {.node_id = 3, .instance_id = first_id + index, .kind = DAW_AUDIO_PROCESSOR_KIND_SPECTRAL,
        .state_version = 2, .state_size = 64, .bypassed = 0, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .latency_frames = 512, .tail_frames = 0,
        .parameter_count = 0, .parameter_targets = nullptr, .state = state.data()};
    }
    nodes[2].latency_frames = 512 * count;
    const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION,
      .graph_revision = next_revision, .node_count = 3, .edge_count = 2, .processor_count = count,
      .nodes = nodes.data(), .edges = edges.data(), .processors = processors.data()};
    return daw_audio_core_prepare_graph(core, &request);
  }

  daw_audio_core_result publish() {
    const auto result = daw_audio_core_publish(core, next_revision);
    if (result == DAW_AUDIO_CORE_OK) published = next_revision;
    ++next_revision;
    return result;
  }

  // Renders blocks of a steady tone through the published graph, as the callback would, and checks the heap stays
  // untouched while it runs. Returns the output sum so tests can compare runs.
  double render(const uint32_t blocks) {
    std::array<float, kBlockFrames> tone{};
    std::array<float, kBlockFrames> silence{};
    std::array<float, kBlockFrames> out_left{};
    std::array<float, kBlockFrames> out_right{};
    const float *inputs[]{tone.data(), tone.data(), silence.data(), silence.data()};
    float *outputs[]{out_left.data(), out_right.data()};
    double sum = 0.0;
    for (uint32_t block_index = 0; block_index < blocks; ++block_index) {
      for (uint32_t frame = 0; frame < kBlockFrames; ++frame) {
        tone[frame] = 0.25F * std::sin(0.05F * static_cast<float>(frames_rendered + frame));
      }
      const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = kBlockFrames,
        .channel_count = 2, .input_bus_count = 2, .inputs = inputs, .outputs = outputs, .graph_revision = published,
        .transport_epoch = transport_epoch};
      g_in_callback = true;
      const auto result = daw_audio_core_process(core, &block);
      g_in_callback = false;
      if (result != DAW_AUDIO_CORE_OK) std::fprintf(stderr, "process result %u at revision %u\n", static_cast<unsigned>(result), published);
      CHECK(result == DAW_AUDIO_CORE_OK);
      for (uint32_t frame = 0; frame < kBlockFrames; ++frame) {
        CHECK(std::isfinite(out_left[frame]) && std::isfinite(out_right[frame]));
        sum += static_cast<double>(out_left[frame]) + 2.0 * static_cast<double>(out_right[frame]);
      }
      frames_rendered += kBlockFrames;
    }
    return sum;
  }

  // Enough blocks for every fading ghost to finish (a deletion fade is 5 ms), then the control thread's reclaim.
  void render_past_fades_and_reclaim() {
    render(16);
    daw_audio_core_reclaim_retired_runtime(core);
  }
};

void report(const char *name, const std::size_t bytes) {
  std::printf("%-34s %10zu bytes %8.3f MiB\n", name, bytes, static_cast<double>(bytes) / (1024.0 * 1024.0));
}

// The pools are not part of Core: a core with no spectral processor holds none of their storage.
void test_core_does_not_reserve_spectral_pools() {
  report("sizeof(Core)", sizeof(core_internal::Core));
  CHECK(sizeof(core_internal::Core) < 64u * 1024u * 1024u);
  const std::size_t before = live_spectral_bytes();
  Rig rig;
  CHECK(live_spectral_bytes() == before);
  CHECK(rig.prepare(1, 0) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(4);
  CHECK(live_spectral_bytes() == before);
}

// A typical project has a few spectral devices; prepare holds storage for exactly those.
void test_prepare_allocates_for_the_processors_used() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, 3) == DAW_AUDIO_CORE_OK);
  CHECK(live_spectral_bytes() - base == 3 * kUnitBytes);
  report("typical graph (3 spectral)", live_spectral_bytes() - base);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(live_spectral_bytes() - base == 3 * kUnitBytes);
}

// The capacity limit stays: 32 spectral processors fit, the 33rd is refused and the heap returns to what it was.
void test_maximum_graph_and_capacity_limit() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, kMaximumSpectral) == DAW_AUDIO_CORE_OK);
  CHECK(live_spectral_bytes() - base == kMaximumSpectral * kUnitBytes);
  report("maximum graph (32 spectral)", live_spectral_bytes() - base);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(rig.prepare(1, kMaximumSpectral + 1) == DAW_AUDIO_CORE_CAPACITY_EXCEEDED);
  CHECK(live_spectral_bytes() - base == kMaximumSpectral * kUnitBytes);
  rig.render(4);
}

// Growing while the callback renders: the callback allocates nothing, the running processors keep their state, and the
// new processors appear only once their revision is published.
void test_grow_during_playback() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, 2) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(rig.prepare(1, 5) == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(live_spectral_bytes() - base == 5 * kUnitBytes);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(16);
  CHECK(live_spectral_bytes() - base == 5 * kUnitBytes);
  CHECK(g_callback_heap_events == 0);
}

// Removed processors keep their storage while they fade out in the callback, and lose it only once the callback has
// finished the block they retired in and the control thread reclaims them. Growing again afterwards starts clean.
void test_shrink_then_grow() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, 4) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(rig.prepare(1, 1) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  // Published, not yet rendered: the three deleted processors are ghosts the callback is about to fade.
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  daw_audio_core_reclaim_retired_runtime(rig.core);
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  rig.render(1);
  daw_audio_core_reclaim_retired_runtime(rig.core);
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  rig.render_past_fades_and_reclaim();
  CHECK(live_spectral_bytes() - base == 1 * kUnitBytes);
  CHECK(rig.prepare(1, 4) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  CHECK(g_callback_heap_events == 0);
}

// Storage that was freed and handed out again must be initialised: the same scenario twice gives the same audio.
void test_reused_storage_is_clean() {
  const auto scenario = [] {
    Rig rig;
    double sum = 0.0;
    CHECK(rig.prepare(1, 3) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    sum += rig.render(32);
    CHECK(rig.prepare(1, 0) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render_past_fades_and_reclaim();
    CHECK(rig.prepare(10, 3) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    sum += rig.render(64);
    return sum;
  };
  const double first = scenario();
  const double second = scenario();
  CHECK(first == second);
  std::printf("scenario output sum %.17g\n", first);
}

// An allocation that fails part-way (the control side of an out-of-memory WASM heap) is CAPACITY_EXCEEDED, frees what
// the failed prepare had taken, and leaves the previous graph running and the next prepare able to succeed.
void test_prepare_failing_half_way() {
  // Fail the Nth spectral block: before any, after the first history, after a full unit, after the unit's history.
  for (const std::size_t allowed : {std::size_t{0}, std::size_t{1}, std::size_t{2}, std::size_t{3}, std::size_t{5}}) {
    Rig rig;
    const std::size_t base = live_spectral_bytes();
    CHECK(rig.prepare(1, 1) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(8);
    g_spectral_allocations_left = allowed;
    CHECK(rig.prepare(1, 4) == DAW_AUDIO_CORE_CAPACITY_EXCEEDED);
    g_spectral_allocations_left = SIZE_MAX;
    CHECK(live_spectral_bytes() - base == 1 * kUnitBytes);
    CHECK(daw_audio_core_publish(rig.core, rig.next_revision) == DAW_AUDIO_CORE_STALE_REVISION);
    rig.render(8);
    CHECK(rig.prepare(1, 4) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(8);
    CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
    CHECK(g_callback_heap_events == 0);
  }
}

// A prepare that replaces an unpublished one gives that one's storage back before taking its own.
void test_rapid_back_to_back_prepares() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, 2) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  for (uint32_t round = 0; round < 8; ++round) {
    CHECK(rig.prepare(1, 6 + round) == DAW_AUDIO_CORE_OK);
    ++rig.next_revision;
    CHECK(live_spectral_bytes() - base == (6 + round) * kUnitBytes);
  }
  CHECK(rig.prepare(1, 3) == DAW_AUDIO_CORE_OK);
  CHECK(live_spectral_bytes() - base == 3 * kUnitBytes);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(16);
  CHECK(live_spectral_bytes() - base == 3 * kUnitBytes);
  CHECK(g_callback_heap_events == 0);
}

// A transport epoch change between prepare and publish does not touch the prepared storage.
void test_transport_epoch_change_mid_hand_over() {
  Rig rig;
  const std::size_t base = live_spectral_bytes();
  CHECK(rig.prepare(1, 2) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(rig.prepare(1, 4) == DAW_AUDIO_CORE_OK);
  const daw_audio_transport_state transport{.epoch = 2, .running = 0, .frame = 0, .tempo_bpm = 120.0,
    .time_signature_numerator = 4, .time_signature_denominator = 4};
  CHECK(daw_audio_core_set_transport(rig.core, &transport) == DAW_AUDIO_CORE_OK);
  rig.transport_epoch = 2;
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  rig.render(4);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(16);
  CHECK(live_spectral_bytes() - base == 4 * kUnitBytes);
  CHECK(g_callback_heap_events == 0);
}

// Destroying a core frees everything it holds, published, prepared or fading.
void test_destroy_releases_all_spectral_storage() {
  const std::size_t base = live_spectral_bytes();
  {
    Rig rig;
    CHECK(rig.prepare(1, 6) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(8);
    CHECK(rig.prepare(1, 2) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(1);
    CHECK(rig.prepare(1, 9) == DAW_AUDIO_CORE_OK);
  }
  CHECK(live_spectral_bytes() == base);
}

}  // namespace

int main() {
  test_core_does_not_reserve_spectral_pools();
  test_prepare_allocates_for_the_processors_used();
  test_maximum_graph_and_capacity_limit();
  test_grow_during_playback();
  test_shrink_then_grow();
  test_reused_storage_is_clean();
  test_prepare_failing_half_way();
  test_rapid_back_to_back_prepares();
  test_transport_epoch_change_mid_hand_over();
  test_destroy_releases_all_spectral_storage();
  std::printf("%s\n", g_failures == 0 ? "ok" : "FAILED");
  return g_failures == 0 ? 0 : 1;
}
