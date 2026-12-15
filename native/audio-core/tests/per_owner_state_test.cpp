// Processor history and instrument runtime are allocated per owner by prepare, not reserved in Core for the maximum
// graph. These tests pin the lifecycle of that storage: what a graph holds, that a retired owner's storage outlives the
// callback's last read and is freed by reclaim, that a state-keeping edit keeps its blocks, that a prepare whose
// allocation fails publishes nothing, and that the render thread never touches the heap.
// The global allocation functions are replaced, so the tests see every owner block and every callback allocation.
#include "daw/audio_core.h"
#include "../src/audio_core_internal.h"
#include "dsp_harness_states.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <new>
#include <vector>

namespace {

namespace core_internal = daw::audio_core_internal;

constexpr std::size_t kTrackedBytes = 256;
constexpr std::size_t kMaximumTracked = 32768;
constexpr uint32_t kBlockFrames = 128;
// A Core that still holds the maximum graph's history and runtime is far above this.
constexpr std::size_t kCoreBytesBound = 16u * 1024u * 1024u;

using Overrides = core_internal::Core::ProcessorOverrides;

// Every type prepare allocates once per processor or instrument owner. A block of exactly one of these sizes is an
// owner block. Instrument configurations follow their node's plan bank rather than its slot, so they are counted apart.
constexpr std::array kOwnerSizes{
  sizeof(core_internal::UtilityHistory), sizeof(core_internal::SaturatorHistory), sizeof(core_internal::EqHistory),
  sizeof(core_internal::ModulationHistory), sizeof(core_internal::DelayHistory), sizeof(core_internal::ReverbHistory),
  sizeof(core_internal::LimiterHistory), sizeof(core_internal::GateHistory), sizeof(core_internal::CompressorHistory),
  sizeof(core_internal::AutoFilterHistory), sizeof(core_internal::LoFiHistory), sizeof(Overrides),
  sizeof(core_internal::InstrumentNodeState),
};
constexpr std::size_t kConfigurationBytes = sizeof(core_internal::InstrumentConfiguration);

bool is_owner_size(const std::size_t bytes) {
  return std::find(kOwnerSizes.begin(), kOwnerSizes.end(), bytes) != kOwnerSizes.end();
}

struct Tracked {
  void *block;
  std::size_t bytes;
};

std::array<Tracked, kMaximumTracked> g_tracked{};
std::size_t g_tracked_count = 0;
// In the callback, no allocation and no free is allowed; every attempt is counted.
bool g_in_callback = false;
std::size_t g_callback_heap_events = 0;
// Owner-sized allocations that may still succeed; SIZE_MAX means no limit.
std::size_t g_owner_allocations_left = SIZE_MAX;

void *allocate(const std::size_t bytes, const bool may_fail) {
  if (g_in_callback) ++g_callback_heap_events;
  if (may_fail && (is_owner_size(bytes) || bytes == kConfigurationBytes)) {
    if (g_owner_allocations_left == 0) return nullptr;
    if (g_owner_allocations_left != SIZE_MAX) --g_owner_allocations_left;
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
  for (std::size_t index = g_tracked_count; index-- > 0;) {
    if (g_tracked[index].block != block) continue;
    g_tracked[index] = g_tracked[--g_tracked_count];
    break;
  }
  std::free(block);
}

std::vector<void *> owner_blocks() {
  std::vector<void *> blocks;
  for (std::size_t index = 0; index < g_tracked_count; ++index) {
    if (is_owner_size(g_tracked[index].bytes)) blocks.push_back(g_tracked[index].block);
  }
  std::sort(blocks.begin(), blocks.end());
  return blocks;
}

std::size_t owner_bytes() {
  std::size_t total = 0;
  for (std::size_t index = 0; index < g_tracked_count; ++index) {
    if (is_owner_size(g_tracked[index].bytes)) total += g_tracked[index].bytes;
  }
  return total;
}

std::size_t blocks_of(const std::size_t bytes) {
  std::size_t count = 0;
  for (std::size_t index = 0; index < g_tracked_count; ++index) count += g_tracked[index].bytes == bytes ? 1u : 0u;
  return count;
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

// Processor kinds are numbered from 1 in the order of kHarnessEffectStates.
const HarnessEffectState &effect(const uint32_t kind) { return kHarnessEffectStates[kind - 1u]; }

// The latency a descriptor must declare: the limiter's is its lookahead in frames at the rig's rate.
uint32_t declared_latency(const HarnessEffectState &state) {
  if (state.kind != DAW_AUDIO_PROCESSOR_KIND_LIMITER) return state.latency_frames;
  float lookahead_ms = 0.0F;
  std::memcpy(&lookahead_ms, state.bytes.data() + 12, sizeof(lookahead_ms));
  return daw::audio_core::LimiterKernel::latency_frames(lookahead_ms, 48000.0);
}

// What one processor of this kind holds: its history and its override table.
std::size_t owner_bytes_of(const uint32_t kind) {
  switch (kind) {
    case DAW_AUDIO_PROCESSOR_KIND_UTILITY: return sizeof(core_internal::UtilityHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_SATURATOR: return sizeof(core_internal::SaturatorHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_EQ: return sizeof(core_internal::EqHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_CHORUS:
    case DAW_AUDIO_PROCESSOR_KIND_FLANGER:
    case DAW_AUDIO_PROCESSOR_KIND_PHASER:
    case DAW_AUDIO_PROCESSOR_KIND_TREMOLO:
    case DAW_AUDIO_PROCESSOR_KIND_AUTOPAN:
    case DAW_AUDIO_PROCESSOR_KIND_ENSEMBLE: return sizeof(core_internal::ModulationHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_GATE: return sizeof(core_internal::GateHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR: return sizeof(core_internal::CompressorHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_LIMITER: return sizeof(core_internal::LimiterHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_DELAY: return sizeof(core_internal::DelayHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_REVERB: return sizeof(core_internal::ReverbHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER: return sizeof(core_internal::AutoFilterHistory) + sizeof(Overrides);
    case DAW_AUDIO_PROCESSOR_KIND_LOFI: return sizeof(core_internal::LoFiHistory) + sizeof(Overrides);
    default: return 0;
  }
}

constexpr std::array kKinds{
  DAW_AUDIO_PROCESSOR_KIND_UTILITY, DAW_AUDIO_PROCESSOR_KIND_SATURATOR, DAW_AUDIO_PROCESSOR_KIND_EQ,
  DAW_AUDIO_PROCESSOR_KIND_CHORUS, DAW_AUDIO_PROCESSOR_KIND_FLANGER, DAW_AUDIO_PROCESSOR_KIND_PHASER,
  DAW_AUDIO_PROCESSOR_KIND_TREMOLO, DAW_AUDIO_PROCESSOR_KIND_AUTOPAN, DAW_AUDIO_PROCESSOR_KIND_ENSEMBLE,
  DAW_AUDIO_PROCESSOR_KIND_GATE, DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR, DAW_AUDIO_PROCESSOR_KIND_LIMITER,
  DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_REVERB, DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER,
  DAW_AUDIO_PROCESSOR_KIND_LOFI,
};

// A graph: two sources, an optional instrument and the master, with the processors in one chain on the master.
struct Spec {
  std::vector<uint32_t> kinds;
  bool instrument = false;
  uint32_t voices = 4;

  static Spec of(const std::vector<uint32_t> &kinds, const bool instrument = false) {
    Spec spec;
    spec.kinds = kinds;
    spec.instrument = instrument;
    return spec;
  }
};

struct Rig {
  daw_audio_core_handle core = 0;
  uint32_t published = 0;
  uint32_t next_revision = 1;
  uint64_t frames_rendered = 0;

  Rig() {
    const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = 1024,
      .max_channels = 2, .max_assets = 1, .sample_rate_hz = 48000};
    CHECK(daw_audio_core_create(&config, &core) == DAW_AUDIO_CORE_OK);
  }
  ~Rig() { daw_audio_core_destroy(core); }
  Rig(const Rig &) = delete;
  Rig &operator=(const Rig &) = delete;

  daw_audio_core_result prepare(const Spec &spec) {
    std::vector<daw_audio_processor_descriptor> processors;
    uint32_t latency = 0;
    for (const uint32_t kind : spec.kinds) {
      const HarnessEffectState &state = effect(kind);
      const uint32_t effect_latency = declared_latency(state);
      processors.push_back({.node_id = 3, .instance_id = 100u + kind, .kind = state.kind,
        .state_version = state.schema_version, .state_size = static_cast<uint32_t>(state.bytes.size()), .bypassed = 0,
        .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .latency_frames = effect_latency, .tail_frames = 0, .parameter_count = 0, .parameter_targets = nullptr,
        .state = state.bytes.data()});
      latency += effect_latency;
    }
    std::vector<daw_audio_graph_node_descriptor> nodes{
      {.id = 1, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0},
      {.id = 2, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 1, .latency_frames = 0},
      {.id = 3, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = latency},
    };
    std::vector<daw_audio_graph_edge_descriptor> edges{
      {.id = 1, .from_node_id = 1, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
      {.id = 2, .from_node_id = 2, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
    };
    if (spec.instrument) {
      daw_audio_graph_node_descriptor node{.id = 4, .kind = DAW_AUDIO_GRAPH_NODE_INSTRUMENT,
        .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO};
      node.instrument = {.kind = DAW_AUDIO_INSTRUMENT_KIND_SYNTH, .version = 1, .voice_capacity = spec.voices};
      nodes.push_back(node);
      edges.push_back({.id = 3, .from_node_id = 4, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0});
    }
    const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION,
      .graph_revision = next_revision, .node_count = static_cast<uint32_t>(nodes.size()),
      .edge_count = static_cast<uint32_t>(edges.size()), .processor_count = static_cast<uint32_t>(processors.size()),
      .nodes = nodes.data(), .edges = edges.data(), .processors = processors.data()};
    return daw_audio_core_prepare_graph(core, &request);
  }

  daw_audio_core_result publish() {
    const auto result = daw_audio_core_publish(core, next_revision);
    if (result == DAW_AUDIO_CORE_OK) published = next_revision++;
    return result;
  }

  bool commit(const Spec &spec) {
    const auto prepared = prepare(spec);
    if (prepared != DAW_AUDIO_CORE_OK) {
      const auto diagnostic = daw_audio_core_get_graph_validation_diagnostic(core);
      std::fprintf(stderr, "prepare of %zu processors (first kind %u)%s returned %u (diagnostic code %u index %u actual %u limit %u)\n",
        spec.kinds.size(), spec.kinds.empty() ? 0u : spec.kinds[0], spec.instrument ? " and an instrument" : "",
        static_cast<unsigned>(prepared), diagnostic.code, diagnostic.index, diagnostic.actual, diagnostic.limit);
      return false;
    }
    const auto published_result = publish();
    if (published_result != DAW_AUDIO_CORE_OK) std::fprintf(stderr, "publish returned %u\n", static_cast<unsigned>(published_result));
    return published_result == DAW_AUDIO_CORE_OK;
  }

  uint32_t reclaim() { return daw_audio_core_reclaim_retired_runtime(core); }

  // Renders blocks of a steady tone through the published graph, as the callback would. Returns the output sum.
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
        .transport_epoch = 0};
      g_in_callback = true;
      const auto result = daw_audio_core_process(core, &block);
      g_in_callback = false;
      CHECK(result == DAW_AUDIO_CORE_OK);
      for (uint32_t frame = 0; frame < kBlockFrames; ++frame) {
        CHECK(std::isfinite(out_left[frame]) && std::isfinite(out_right[frame]));
        sum += static_cast<double>(out_left[frame]) + 2.0 * static_cast<double>(out_right[frame]);
      }
      frames_rendered += kBlockFrames;
    }
    return sum;
  }
};

std::size_t expected_bytes(const Spec &spec) {
  std::size_t total = spec.instrument ? sizeof(core_internal::InstrumentNodeState) : 0;
  for (const uint32_t kind : spec.kinds) total += owner_bytes_of(kind);
  return total;
}

// Failure mode: the core still reserves the maximum graph's history and runtime.
void test_core_does_not_reserve_the_maximum_graph() {
  CHECK(sizeof(core_internal::Core) < kCoreBytesBound);
}

// Failure mode: an owner's storage is missing (the callback would read a null block) or never allocated at all.
void test_each_kind_holds_exactly_its_own_storage() {
  for (const uint32_t kind : kKinds) {
    Rig rig;
    const std::size_t before = owner_bytes();
    CHECK(rig.commit(Spec::of({kind})));
    CHECK(owner_bytes() - before == owner_bytes_of(kind));
    rig.render(4);
    // Removing the processor retires it; the storage goes only when reclaim sees the callback past it.
    CHECK(rig.commit(Spec::of({})));
    rig.render(8);
    CHECK(rig.reclaim() > 0);
    CHECK(owner_bytes() == before);
  }
}

// Failure mode: the instrument keeps the runtime of every node slot, or leaves it behind when the node is removed.
void test_instrument_runtime_is_per_node() {
  Rig rig;
  const std::size_t before = blocks_of(sizeof(core_internal::InstrumentNodeState));
  CHECK(rig.commit(Spec::of({}, true)));
  CHECK(blocks_of(sizeof(core_internal::InstrumentNodeState)) - before == 1);
  CHECK(blocks_of(kConfigurationBytes) == 1);
  rig.render(4);
  CHECK(rig.commit(Spec::of({})));
  rig.render(8);
  rig.reclaim();
  CHECK(blocks_of(sizeof(core_internal::InstrumentNodeState)) == before);
}

// Failure mode: use after free. A deleted processor and a deleted instrument keep fading as ghosts; their storage must
// outlive the callback's last read of it. Run under AddressSanitizer for the read itself.
void test_retired_owner_storage_outlives_the_fade() {
  Rig rig;
  const Spec full = Spec::of({DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_EQ, DAW_AUDIO_PROCESSOR_KIND_LIMITER}, true);
  CHECK(rig.commit(full));
  rig.render(8);
  const auto live = owner_blocks();
  CHECK(!live.empty());
  CHECK(rig.commit(Spec::of({})));
  // The callback has not finished a block since publication: nothing may be freed yet.
  CHECK(rig.reclaim() == 0);
  CHECK(owner_blocks() == live);
  rig.render(16);
  CHECK(rig.reclaim() > 0);
  CHECK(owner_blocks().empty());
  // A second reclaim finds nothing left, so nothing is freed twice.
  CHECK(rig.reclaim() == 0);
}

// Failure mode: state lost on replacement. An edit the processor survives (same instance, same structure) keeps its
// block, and so what it has heard: the output after the edit matches a core that never saw one.
void test_kept_processor_keeps_its_history() {
  const Spec spec = Spec::of({DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_UTILITY, DAW_AUDIO_PROCESSOR_KIND_EQ});
  Rig edited;
  Rig steady;
  CHECK(edited.commit(spec));
  CHECK(steady.commit(spec));
  edited.render(64);
  steady.render(64);
  const auto before = owner_blocks();
  CHECK(edited.commit(spec));
  const auto after = owner_blocks();
  CHECK(after == before);
  CHECK(std::fabs(edited.render(64) - steady.render(64)) < 1e-3);
}

// Failure mode: a prepare whose allocation fails half-publishes, leaks what it already allocated, or leaves the core
// unable to prepare again. Every owner allocation of a growing edit is made to fail in turn.
void test_failed_allocation_rejects_prepare_cleanly() {
  Rig rig;
  const Spec base = Spec::of({DAW_AUDIO_PROCESSOR_KIND_UTILITY, DAW_AUDIO_PROCESSOR_KIND_DELAY}, true);
  Spec grown = Spec::of({DAW_AUDIO_PROCESSOR_KIND_UTILITY, DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_SATURATOR,
    DAW_AUDIO_PROCESSOR_KIND_GATE, DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR, DAW_AUDIO_PROCESSOR_KIND_LIMITER,
    DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER, DAW_AUDIO_PROCESSOR_KIND_LOFI, DAW_AUDIO_PROCESSOR_KIND_CHORUS,
    DAW_AUDIO_PROCESSOR_KIND_REVERB, DAW_AUDIO_PROCESSOR_KIND_EQ}, true);
  grown.voices = 8;
  CHECK(rig.commit(base));
  rig.render(8);
  const auto baseline = owner_blocks();
  const uint32_t published = rig.published;
  bool prepared = false;
  uint32_t failures = 0;
  for (std::size_t allow = 0; allow < 96 && !prepared; ++allow) {
    g_owner_allocations_left = allow;
    const auto result = rig.prepare(grown);
    g_owner_allocations_left = SIZE_MAX;
    if (result == DAW_AUDIO_CORE_OK) {
      prepared = true;
      break;
    }
    ++failures;
    CHECK(result == DAW_AUDIO_CORE_CAPACITY_EXCEEDED);
    CHECK(daw_audio_core_publish(rig.core, rig.next_revision) != DAW_AUDIO_CORE_OK);
    CHECK(rig.published == published);
    CHECK(owner_blocks() == baseline);
    rig.render(2);
  }
  CHECK(failures > 10);
  CHECK(prepared);
  CHECK(rig.publish() == DAW_AUDIO_CORE_OK);
  rig.render(8);
  CHECK(owner_bytes() >= expected_bytes(grown));
}

// Failure mode: allocation or free on the render thread, in steady state and across the hand-over of an edit.
void test_render_never_touches_the_heap() {
  Rig rig;
  const Spec full = Spec::of({DAW_AUDIO_PROCESSOR_KIND_UTILITY, DAW_AUDIO_PROCESSOR_KIND_SATURATOR, DAW_AUDIO_PROCESSOR_KIND_EQ,
    DAW_AUDIO_PROCESSOR_KIND_CHORUS, DAW_AUDIO_PROCESSOR_KIND_GATE, DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR,
    DAW_AUDIO_PROCESSOR_KIND_LIMITER, DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_REVERB,
    DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER, DAW_AUDIO_PROCESSOR_KIND_LOFI}, true);
  CHECK(rig.commit(full));
  g_callback_heap_events = 0;
  rig.render(64);
  CHECK(rig.commit(Spec::of({DAW_AUDIO_PROCESSOR_KIND_UTILITY}, true)));
  rig.render(64);
  CHECK(rig.commit(full));
  rig.render(64);
  CHECK(g_callback_heap_events == 0);
}

// Failure mode: storage leaks or is released twice when the core goes away with owners still live.
void test_destroy_releases_every_owner() {
  const std::size_t before = g_tracked_count;
  {
    Rig rig;
    CHECK(rig.commit(Spec::of({DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_REVERB, DAW_AUDIO_PROCESSOR_KIND_LIMITER}, true)));
    rig.render(8);
    CHECK(rig.commit(Spec::of({DAW_AUDIO_PROCESSOR_KIND_EQ})));
    CHECK(owner_bytes() > 0);
  }
  CHECK(g_tracked_count == before);
}

// Failure mode: a replaced instrument loses the runtime its voices fade out of, or the replacement shares it.
void test_replaced_instrument_keeps_both_runtimes_until_the_fade_ends() {
  Rig rig;
  Spec spec = Spec::of({}, true);
  CHECK(rig.commit(spec));
  rig.render(8);
  spec.voices = 8;
  CHECK(rig.commit(spec));
  CHECK(blocks_of(sizeof(core_internal::InstrumentNodeState)) == 2);
  rig.reclaim();
  CHECK(blocks_of(sizeof(core_internal::InstrumentNodeState)) == 2);
  rig.render(32);
  rig.reclaim();
  CHECK(blocks_of(sizeof(core_internal::InstrumentNodeState)) == 1);
}

// Failure mode: undo and redo (the same two graphs, alternately) grow the heap, or free what the other graph needs.
void test_undo_redo_cycles_are_stable() {
  Rig rig;
  const Spec a = Spec::of({DAW_AUDIO_PROCESSOR_KIND_DELAY, DAW_AUDIO_PROCESSOR_KIND_EQ}, true);
  const Spec b = Spec::of({DAW_AUDIO_PROCESSOR_KIND_EQ, DAW_AUDIO_PROCESSOR_KIND_REVERB});
  CHECK(rig.commit(a));
  rig.render(16);
  for (uint32_t cycle = 0; cycle < 6; ++cycle) {
    CHECK(rig.commit(b));
    rig.render(16);
    rig.reclaim();
    CHECK(rig.commit(a));
    rig.render(16);
    rig.reclaim();
  }
  CHECK(owner_bytes() == expected_bytes(a));
}

// Failure mode: an instrument's runtime allocation fails while its configuration is set on a prepared plan. The plan
// then names a node slot that holds no runtime, so it must not publish; a published plan would hand the callback a
// missing block.
void test_failed_runtime_on_prepared_plan_refuses_publish() {
  Rig rig;
  CHECK(rig.prepare(Spec::of({}, true)) == DAW_AUDIO_CORE_OK);
  const daw_audio_synth_state synth{
    .version = 1, .seed = 19,
    .oscillators = {{.enabled = 1, .waveform = DAW_AUDIO_SYNTH_WAVEFORM_SINE, .level = 0.5F}},
    .filter_cutoff_hz = 1000.0F, .filter_resonance = 0.0F,
    .filter_sustain = 0.5F, .amp_sustain = 1.0F, .amp_release_ms = 1.0F,
    .lfo_rate_hz = 1.0F, .output_gain = 0.75F,
  };
  constexpr uint64_t kSynthNode = 4;
  g_owner_allocations_left = 0;
  const auto configured = daw_audio_core_configure_synth(rig.core, kSynthNode, &synth);
  g_owner_allocations_left = SIZE_MAX;
  CHECK(configured == DAW_AUDIO_CORE_CAPACITY_EXCEEDED);
  CHECK(rig.publish() != DAW_AUDIO_CORE_OK);
  CHECK(rig.published == 0);
  // The same revision prepares again and publishes; the callback then renders the new plan.
  CHECK(rig.commit(Spec::of({}, true)));
  rig.render(8);
}

}  // namespace

int main() {
  test_core_does_not_reserve_the_maximum_graph();
  test_each_kind_holds_exactly_its_own_storage();
  test_instrument_runtime_is_per_node();
  test_retired_owner_storage_outlives_the_fade();
  test_kept_processor_keeps_its_history();
  test_failed_allocation_rejects_prepare_cleanly();
  test_render_never_touches_the_heap();
  test_destroy_releases_every_owner();
  test_replaced_instrument_keeps_both_runtimes_until_the_fade_ends();
  test_undo_redo_cycles_are_stable();
  test_failed_runtime_on_prepared_plan_refuses_publish();
  if (g_failures != 0) {
    std::fprintf(stderr, "%d check(s) failed\n", g_failures);
    return 1;
  }
  std::printf("per-owner state tests passed\n");
  return 0;
}
