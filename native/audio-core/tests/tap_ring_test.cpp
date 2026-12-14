// Tap history rings are sized by what the prepared graph reads and handed to the callback at publication. These tests
// pin the lifecycle: what an empty, typical and maximum graph hold, which samples a read returns across a hand-over,
// when storage is freed, and that a prepare that fails part-way leaves the previous graph and heap as they were.
// The global allocation functions are replaced, so the tests see every ring block and any allocation the callback makes.
#include "daw/audio_core.h"
#include "../src/audio_core_internal.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <new>
#include <vector>

namespace {

namespace core_internal = daw::audio_core_internal;

constexpr uint32_t kBlockFrames = 128;
constexpr uint32_t kFloorFrames = 4096;
constexpr std::size_t kMinimumRingBytes = 2u * sizeof(float) * kFloorFrames;
constexpr std::size_t kMaximumRingBytes = 2u * sizeof(float) * kMaximumGraphLatencyFrames;
constexpr std::size_t kOldWorstCaseBytes = core_internal::kTapHistorySlots * kMaximumRingBytes;
constexpr std::size_t kMaximumTracked = 1024;

struct Tracked {
  void *block;
  std::size_t bytes;
};

std::array<Tracked, kMaximumTracked> g_tracked{};
std::size_t g_tracked_count = 0;
bool g_in_callback = false;
std::size_t g_callback_heap_events = 0;
// Ring blocks that may still be allocated; SIZE_MAX means no limit.
std::size_t g_ring_allocations_left = SIZE_MAX;

// A ring is 2 channels x a power-of-two frame count x 4 B, so its byte size is a power of two from 32 KiB to 512 KiB.
bool is_ring(const std::size_t bytes) {
  return bytes >= kMinimumRingBytes && bytes <= kMaximumRingBytes && (bytes & (bytes - 1u)) == 0;
}

void *allocate(const std::size_t bytes, const bool may_fail) {
  if (g_in_callback) ++g_callback_heap_events;
  if (may_fail && is_ring(bytes)) {
    if (g_ring_allocations_left == 0) return nullptr;
    if (g_ring_allocations_left != SIZE_MAX) --g_ring_allocations_left;
  }
  void *block = std::malloc(bytes == 0 ? 1 : bytes);
  if (block == nullptr) std::abort();
  if (bytes >= kMinimumRingBytes) {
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

std::size_t live_ring_bytes() {
  std::size_t total = 0;
  for (std::size_t index = 0; index < g_tracked_count; ++index) {
    if (is_ring(g_tracked[index].bytes)) total += g_tracked[index].bytes;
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

std::size_t ring_bytes_for(const uint32_t frames) {
  uint32_t capacity = kFloorFrames;
  while (capacity < frames) capacity *= 2;
  return 2u * sizeof(float) * capacity;
}

// Sample value the source plays at an absolute frame: unique per frame and exact in float, so an output sample says
// which frame it was read from.
float ramp(const uint64_t frame) { return static_cast<float>(frame + 1u) / 16384.0F; }

struct Source {
  uint64_t id;
  uint32_t latency;
  // Bus 0 plays the ramp, bus 1 is silent.
  uint32_t bus;
  uint32_t taps;  // how many of PRE_FX, PRE_FADER, POST_FADER feed the master (1 = post-fader only)
};

constexpr uint64_t kMasterId = 1000;

// Sources feed one master. A source with less latency than the slowest one is read with the difference as its delay.
struct Rig {
  daw_audio_core_handle core = 0;
  uint32_t published = 0;
  uint32_t next_revision = 1;
  uint64_t frames_rendered = 0;
  uint32_t transport_epoch = 0;
  std::vector<float> left;

  Rig() {
    const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = 1024,
      .max_channels = 2, .max_assets = 1, .sample_rate_hz = 48000};
    CHECK(daw_audio_core_create(&config, &core) == DAW_AUDIO_CORE_OK);
    left.reserve(1u << 19);
  }
  ~Rig() { daw_audio_core_destroy(core); }
  Rig(const Rig &) = delete;
  Rig &operator=(const Rig &) = delete;

  daw_audio_core_result prepare(const std::vector<Source> &sources) {
    std::vector<daw_audio_graph_node_descriptor> nodes;
    std::vector<daw_audio_graph_edge_descriptor> edges;
    // The core checks each edge's declared delay against the slowest path into the master.
    uint32_t slowest = 0;
    for (const Source &source : sources) slowest = std::max(slowest, source.latency);
    for (const Source &source : sources) {
      nodes.push_back({.id = source.id, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = source.bus, .latency_frames = source.latency});
      const uint32_t taps[]{DAW_AUDIO_GRAPH_EDGE_POST_FADER, DAW_AUDIO_GRAPH_EDGE_PRE_FADER, DAW_AUDIO_GRAPH_EDGE_PRE_FX};
      for (uint32_t tap = 0; tap < source.taps; ++tap) {
        edges.push_back({.id = 100 * (tap + 1) + source.id, .from_node_id = source.id, .to_node_id = kMasterId, .gain = 1.0F,
          .tap = taps[tap], .sidechain = 0, .pdc_delay_frames = slowest - (taps[tap] == DAW_AUDIO_GRAPH_EDGE_PRE_FX ? 0u : source.latency)});
      }
    }
    nodes.push_back({.id = kMasterId, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0});
    const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION,
      .graph_revision = next_revision, .node_count = static_cast<uint32_t>(nodes.size()),
      .edge_count = static_cast<uint32_t>(edges.size()), .processor_count = 0, .nodes = nodes.data(),
      .edges = edges.data(), .processors = nullptr};
    return daw_audio_core_prepare_graph(core, &request);
  }

  daw_audio_core_result publish() {
    const auto result = daw_audio_core_publish(core, next_revision);
    if (result == DAW_AUDIO_CORE_OK) published = next_revision;
    ++next_revision;
    return result;
  }

  void render(const uint32_t blocks) {
    std::array<float, kBlockFrames> tone{};
    std::array<float, kBlockFrames> silence{};
    std::array<float, kBlockFrames> out_left{};
    std::array<float, kBlockFrames> out_right{};
    const float *inputs[]{tone.data(), tone.data(), silence.data(), silence.data()};
    float *outputs[]{out_left.data(), out_right.data()};
    for (uint32_t block_index = 0; block_index < blocks; ++block_index) {
      for (uint32_t frame = 0; frame < kBlockFrames; ++frame) tone[frame] = ramp(frames_rendered + frame);
      const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = kBlockFrames,
        .channel_count = 2, .input_bus_count = 2, .inputs = inputs, .outputs = outputs, .graph_revision = published,
        .transport_epoch = transport_epoch};
      g_in_callback = true;
      const auto result = daw_audio_core_process(core, &block);
      g_in_callback = false;
      CHECK(result == DAW_AUDIO_CORE_OK);
      left.insert(left.end(), out_left.begin(), out_left.end());
      frames_rendered += kBlockFrames;
    }
  }

  void render_frames(const uint32_t frames) { render((frames + kBlockFrames - 1) / kBlockFrames); }

  void reclaim() { daw_audio_core_reclaim_retired_runtime(core); }

  // True when every frame in [from, to) is the ramp read `delay` frames back, or silence where that frame is older than
  // `oldest` (what no ring held) or before the start.
  bool output_is_delayed_ramp(const uint64_t from, const uint64_t to, const uint32_t delay, const uint64_t oldest) const {
    for (uint64_t frame = from; frame < to; ++frame) {
      const bool present = frame >= delay && frame - delay >= oldest;
      const float expected = present ? ramp(frame - delay) : 0.0F;
      if (left[frame] != expected) {
        std::fprintf(stderr, "  frame %llu: got %.9g expected %.9g (delay %u, oldest %llu)\n",
          static_cast<unsigned long long>(frame), static_cast<double>(left[frame]), static_cast<double>(expected), delay,
          static_cast<unsigned long long>(oldest));
        return false;
      }
    }
    return true;
  }
};

void report(const char *name, const std::size_t bytes) {
  std::printf("%-34s %10zu bytes %8.3f MiB\n", name, bytes, static_cast<double>(bytes) / (1024.0 * 1024.0));
}

// Two sources and a master, no delay: every tap holds only the floor.
void test_empty_graph_holds_floors() {
  Rig rig;
  CHECK(live_ring_bytes() == 0);
  CHECK(rig.prepare({}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(4);
  report("empty graph (master only)", live_ring_bytes());
  CHECK(live_ring_bytes() == 3 * kMinimumRingBytes);
}

// A typical project: 30 tracks, one with a plug-in that adds latency, so every other track is delayed by it.
void test_typical_graph() {
  Rig rig;
  std::vector<Source> sources;
  for (uint64_t id = 1; id <= 30; ++id) sources.push_back({id, id == 30 ? 1500u : 0u, 1, 1});
  CHECK(rig.prepare(sources) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  report("typical graph (30 tracks)", live_ring_bytes());
  CHECK(live_ring_bytes() == 31 * 3 * kMinimumRingBytes);
  CHECK(live_ring_bytes() < 8u * 1024u * 1024u);
}

// Every tap read at 65,536 frames. The ring is never larger than the one the old build gave every tap, so the total
// can only be at or under what it held.
void test_maximum_graph_never_exceeds_the_old_worst_case() {
  Rig rig;
  std::vector<Source> sources;
  for (uint64_t id = 1; id <= 62; ++id) sources.push_back({id, 0, 1, 3});
  sources.push_back({63, kMaximumGraphLatencyFrames, 1, 1});
  CHECK(rig.prepare(sources) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  report("maximum graph (62 x 3 taps)", live_ring_bytes());
  CHECK(live_ring_bytes() == 62 * 3 * kMaximumRingBytes + 2 * 3 * kMinimumRingBytes);
  CHECK(live_ring_bytes() <= kOldWorstCaseBytes);
  CHECK(g_callback_heap_events == 0);
}

// One tap at the largest delay the core accepts reads its full history.
void test_tap_at_maximum_delay() {
  Rig rig;
  const uint32_t maximum = kMaximumGraphLatencyFrames;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, maximum, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  CHECK(live_ring_bytes() == kMaximumRingBytes + 8 * kMinimumRingBytes);
  rig.render_frames(maximum + 8192);
  CHECK(rig.output_is_delayed_ramp(0, rig.left.size(), maximum, 0));
  CHECK(g_callback_heap_events == 0);
}

// Sanity: with no delay the graph passes the ramp through, which is what the delayed checks compare against.
void test_ramp_passes_through_undelayed() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 0, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(rig.output_is_delayed_ramp(0, rig.left.size(), 0, 0));
}

// A delay raised while playing needs a larger ring. The callback keeps writing the old one until the plan is published;
// from then on a read finds the older frames in the displaced ring and the newer ones in the new ring. What no ring held
// (older than the old ring's reach at publication) reads as silence, exactly as in the portable build.
void test_grow_during_playback() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 1000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(100);
  CHECK(rig.output_is_delayed_ramp(0, rig.left.size(), 1000, 0));
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(live_ring_bytes() == 8 * kMinimumRingBytes + ring_bytes_for(1000) + ring_bytes_for(9000));
  rig.render(10);
  const uint64_t publication = rig.frames_rendered;
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(30000);
  CHECK(rig.output_is_delayed_ramp(publication, rig.left.size(), 9000, publication - kFloorFrames));
  rig.reclaim();
  CHECK(live_ring_bytes() == 8 * kMinimumRingBytes + ring_bytes_for(9000));
  CHECK(g_callback_heap_events == 0);
}

// A ring that is no longer needed at its size is replaced by a smaller one; the larger one is kept for the reads that
// still need it and freed once they are past. Growing again afterwards starts from the small ring.
void test_shrink_then_grow() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(20000);
  const std::size_t large = live_ring_bytes();
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 0, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  CHECK(live_ring_bytes() >= large);
  rig.render(8);
  rig.reclaim();
  CHECK(live_ring_bytes() >= large);  // still inside the reach of the displaced ring
  rig.render_frames(2 * kFloorFrames);
  rig.reclaim();
  CHECK(live_ring_bytes() == 9 * kMinimumRingBytes);
  rig.render(8);
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 20000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  const uint64_t publication = rig.frames_rendered;
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(60000);
  CHECK(rig.output_is_delayed_ramp(publication, rig.left.size(), 20000, publication - kFloorFrames));
  rig.reclaim();
  CHECK(live_ring_bytes() == 8 * kMinimumRingBytes + ring_bytes_for(20000));
  CHECK(g_callback_heap_events == 0);
}

// An allocation that fails part-way (the control side of an out-of-memory WASM heap) is CAPACITY_EXCEEDED, frees what
// the failed prepare had taken, and leaves the previous graph running and the next prepare able to succeed.
void test_prepare_failing_half_way() {
  for (const std::size_t allowed : {std::size_t{0}, std::size_t{1}, std::size_t{2}, std::size_t{3}, std::size_t{5}}) {
    Rig rig;
    CHECK(rig.prepare({{1, 0, 0, 1}, {2, 1000, 1, 1}}) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(50);
    const std::size_t base = live_ring_bytes();
    const std::vector<Source> bigger{{1, 0, 0, 1}, {2, 9000, 1, 1}, {3, 0, 1, 1}, {4, 0, 1, 1}};
    g_ring_allocations_left = allowed;
    CHECK(rig.prepare(bigger) == DAW_AUDIO_CORE_CAPACITY_EXCEEDED);
    g_ring_allocations_left = SIZE_MAX;
    CHECK(live_ring_bytes() == base);
    CHECK(daw_audio_core_publish(rig.core, rig.next_revision) == DAW_AUDIO_CORE_STALE_REVISION);
    rig.render(50);
    CHECK(rig.output_is_delayed_ramp(0, rig.left.size(), 1000, 0));
    CHECK(rig.prepare(bigger) == DAW_AUDIO_CORE_OK);
    const uint64_t publication = rig.frames_rendered;
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render_frames(20000);
    CHECK(rig.output_is_delayed_ramp(publication, rig.left.size(), 9000, publication - kFloorFrames));
    CHECK(g_callback_heap_events == 0);
  }
}

// A prepare that replaces an unpublished one gives that one's blocks back before taking its own.
void test_rapid_back_to_back_prepares() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 1000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(50);
  for (uint32_t round = 0; round < 8; ++round) {
    const uint32_t delay = 5000 + 3000 * round;
    CHECK(rig.prepare({{1, 0, 0, 1}, {2, delay, 1, 1}}) == DAW_AUDIO_CORE_OK);
    ++rig.next_revision;
    CHECK(live_ring_bytes() == 8 * kMinimumRingBytes + ring_bytes_for(1000) + ring_bytes_for(delay));
  }
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 3000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(live_ring_bytes() == 8 * kMinimumRingBytes + ring_bytes_for(1000));
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(20000);
  rig.reclaim();
  CHECK(live_ring_bytes() == 9 * kMinimumRingBytes);
  CHECK(rig.output_is_delayed_ramp(rig.frames_rendered - 10000, rig.left.size(), 3000, 0));
  CHECK(g_callback_heap_events == 0);
}

// A transport seek between prepare and publish moves the transport position, not the frames the rings are keyed on.
void test_transport_seek_during_hand_over() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 1000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(50);
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  const daw_audio_transport_state transport{.epoch = 2, .running = 0, .frame = 480000, .tempo_bpm = 120.0,
    .time_signature_numerator = 4, .time_signature_denominator = 4};
  CHECK(daw_audio_core_set_transport(rig.core, &transport) == DAW_AUDIO_CORE_OK);
  rig.transport_epoch = 2;
  rig.render(5);
  const uint64_t publication = rig.frames_rendered;
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(20000);
  CHECK(rig.output_is_delayed_ramp(publication, rig.left.size(), 9000, publication - kFloorFrames));
  CHECK(g_callback_heap_events == 0);
}

// The reader's delay changes in a later revision than the one that created the writer, and the writer is deleted while a
// delayed read of its tap is still fading out. The ring lives as long as either needs it and is then returned.
void test_writer_and_reader_change_at_different_revisions() {
  Rig rig;
  CHECK(rig.prepare({{1, 0, 0, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(50);
  CHECK(live_ring_bytes() == 6 * kMinimumRingBytes);
  CHECK(rig.prepare({{1, 0, 0, 1}, {2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  rig.render(5);
  const uint64_t publication = rig.frames_rendered;
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(12000);
  CHECK(rig.output_is_delayed_ramp(publication, rig.left.size(), 9000, publication - kFloorFrames));
  // Delete the writer (source 1): its delayed edge fades out while source 2 stays.
  CHECK(rig.prepare({{2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(1);
  rig.reclaim();
  CHECK(live_ring_bytes() >= ring_bytes_for(9000));
  rig.render(32);
  rig.reclaim();
  rig.render_frames(2 * kFloorFrames);
  rig.reclaim();
  // The faded writer's rings stay named by the published plan until the next plan replaces it.
  CHECK(live_ring_bytes() >= ring_bytes_for(9000));
  CHECK(rig.prepare({{2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render_frames(2 * kFloorFrames);
  rig.reclaim();
  CHECK(live_ring_bytes() == 6 * kMinimumRingBytes);
  for (const float sample : rig.left) CHECK(std::isfinite(sample));
  CHECK(g_callback_heap_events == 0);
}

// Destroying a core frees every ring, live, displaced or prepared.
void test_destroy_releases_all_rings() {
  CHECK(live_ring_bytes() == 0);
  {
    Rig rig;
    CHECK(rig.prepare({{1, 0, 0, 1}, {2, 1000, 1, 1}}) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(20);
    CHECK(rig.prepare({{1, 0, 0, 1}, {2, 9000, 1, 1}}) == DAW_AUDIO_CORE_OK);
    CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
    rig.render(2);
    CHECK(rig.prepare({{1, 0, 0, 1}, {2, 30000, 1, 1}}) == DAW_AUDIO_CORE_OK);
  }
  CHECK(live_ring_bytes() == 0);
}

}  // namespace

int main() {
  test_ramp_passes_through_undelayed();
  test_empty_graph_holds_floors();
  test_typical_graph();
  test_maximum_graph_never_exceeds_the_old_worst_case();
  test_tap_at_maximum_delay();
  test_grow_during_playback();
  test_shrink_then_grow();
  test_prepare_failing_half_way();
  test_rapid_back_to_back_prepares();
  test_transport_seek_during_hand_over();
  test_writer_and_reader_change_at_different_revisions();
  test_destroy_releases_all_rings();
  std::printf("%s\n", g_failures == 0 ? "ok" : "FAILED");
  return g_failures == 0 ? 0 : 1;
}
