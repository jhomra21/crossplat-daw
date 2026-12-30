// Test-only size report for the audio core. It prints the sizeof of each large Core member and each large heap block
// that create and prepare allocate, sorted by size, and writes the same numbers as JSON to the path in
// DAW_CORE_SIZE_REPORT_JSON (default: the build directory). It changes no product code.
#include "daw/audio_core.h"
#include "../src/audio_core_internal.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

#if !defined(DAW_AUDIO_CORE_ENABLE_NATIVE_GRAPH_HOOKS)
#error "build the size report with the native Core layout (the daw-audio-core target defines it)"
#endif

namespace {

namespace core_internal = daw::audio_core_internal;

// The plan's 1,536 KB stage block is three stages of 128 nodes, two channels, 512 frames, so the report uses 512.
constexpr uint32_t kFramesPerBlock = 512;
constexpr std::size_t kReportedBlockBytes = 64u * 1024u;
constexpr std::size_t kMaximumRecordedBlocks = 256;
constexpr std::size_t kSpectralHistoryBytes = sizeof(core_internal::SpectralHistory);
constexpr std::size_t kSpectralInputBytes = sizeof(core_internal::Core::SpectralInputHistory);
// Core held 177.1 MiB while both spectral pools were fixed members of it, and 39.9 MiB once those were allocated per
// processor, because the histories of 640 processor slots and the runtime of 192 node slots were still members. Those
// are allocated per owner now; what is left is the plan banks and per-block scratch.
constexpr std::size_t kCoreBytesBudget = 8u * 1024u * 1024u;

struct HeapBlock {
  std::size_t bytes;
  const char *phase;
};

// Heap accounting. While a window is open, every allocation of at least kReportedBlockBytes is recorded with the phase
// that made it. Windows open only around create and prepare, so the report's own allocations are not counted.
std::array<HeapBlock, kMaximumRecordedBlocks> g_heap_blocks{};
std::size_t g_heap_block_count = 0;
const char *g_heap_phase = "";
bool g_recording = false;

void *allocate_block(const std::size_t bytes) {
  if (g_recording && bytes >= kReportedBlockBytes) {
    if (g_heap_block_count == g_heap_blocks.size()) std::abort();
    g_heap_blocks[g_heap_block_count++] = HeapBlock{bytes, g_heap_phase};
  }
  return std::malloc(bytes == 0 ? 1 : bytes);
}

void begin_window(const char *phase) {
  g_heap_phase = phase;
  g_recording = true;
}

void end_window() { g_recording = false; }

struct SizedMember {
  const char *name;
  std::size_t bytes;
};

#define CORE_MEMBER(member) SizedMember{#member, sizeof(core_internal::Core::member)}
// Every data member of Core. The unlisted-bytes check in main fails if a member is added here without being listed.
constexpr std::array kCoreMembers{
  CORE_MEMBER(config),
  CORE_MEMBER(graph_validation_diagnostic),
  CORE_MEMBER(prepared_revision),
  CORE_MEMBER(published_revision),
  CORE_MEMBER(rejected_instrument_event_index),
  CORE_MEMBER(prepared_continuity),
  CORE_MEMBER(prepared_instrument_previous_nodes),
  CORE_MEMBER(utility),
  CORE_MEMBER(utility_history),
  CORE_MEMBER(utility_configured),
  CORE_MEMBER(sinc_kernels),
  CORE_MEMBER(granular_windows),
  CORE_MEMBER(assets),
  CORE_MEMBER(asset_retirements),
  CORE_MEMBER(asset_retirement_epochs),
  CORE_MEMBER(paged_config),
  CORE_MEMBER(paged_slots),
  CORE_MEMBER(paged_storage),
  CORE_MEMBER(paged_preparations),
  CORE_MEMBER(paged_access_sequence),
  CORE_MEMBER(transport),
  CORE_MEMBER(last_event_sequence),
  CORE_MEMBER(sample_source_tables),
  CORE_MEMBER(active_sample_sources),
  CORE_MEMBER(graph_slots),
  CORE_MEMBER(prepared_graph),
  CORE_MEMBER(published_graph),
  CORE_MEMBER(staged_processor_state_patches),
  CORE_MEMBER(native_hook_banks),
  CORE_MEMBER(prepared_native_hooks),
  CORE_MEMBER(published_native_hooks),
  CORE_MEMBER(prepare_profiling),
  CORE_MEMBER(prepare_steps),
  CORE_MEMBER(prepare_step_count),
  CORE_MEMBER(graph_stage_buffers),
  CORE_MEMBER(device_tap),
  CORE_MEMBER(spectrum_tap),
  CORE_MEMBER(meter),
  CORE_MEMBER(graph_tap_histories),
  CORE_MEMBER(tap_ring_owners),
  CORE_MEMBER(tap_ring_adopted_at),
  CORE_MEMBER(graph_write_frame),
  CORE_MEMBER(completed_graph_frame),
  CORE_MEMBER(latency_budget),
  CORE_MEMBER(transport_running),
  CORE_MEMBER(latency_move_revision),
  CORE_MEMBER(latency_completed_revision),
  CORE_MEMBER(latency_publication_shift),
  CORE_MEMBER(latency_shrunk_revision),
  CORE_MEMBER(graph_prepare_scratch),
  CORE_MEMBER(processor_history_slots),
  CORE_MEMBER(utility_histories),
  CORE_MEMBER(saturator_histories),
  CORE_MEMBER(eq_histories),
  CORE_MEMBER(modulation_histories),
  CORE_MEMBER(delay_histories),
  CORE_MEMBER(reverb_histories),
  CORE_MEMBER(limiter_histories),
  CORE_MEMBER(gate_histories),
  CORE_MEMBER(compressor_histories),
  CORE_MEMBER(spectral_histories),
  CORE_MEMBER(spectral_inputs),
  CORE_MEMBER(autofilter_histories),
  CORE_MEMBER(lofi_histories),
  CORE_MEMBER(processor_slots),
  CORE_MEMBER(delay_slot_owners),
  CORE_MEMBER(reverb_slot_owners),
  CORE_MEMBER(limiter_slot_owners),
  CORE_MEMBER(gate_slot_owners),
  CORE_MEMBER(compressor_slot_owners),
  CORE_MEMBER(spectral_slot_owners),
  CORE_MEMBER(node_slots),
  CORE_MEMBER(processor_overrides),
  CORE_MEMBER(processor_rest),
  CORE_MEMBER(render_epoch),
  CORE_MEMBER(stale_references),
  CORE_MEMBER(reclaimed_slots),
  CORE_MEMBER(prepared_runtime_held),
  CORE_MEMBER(active_parameter_blocks),
  CORE_MEMBER(event_starts),
  CORE_MEMBER(event_ends),
  CORE_MEMBER(parameter_event_cursors),
  CORE_MEMBER(event_parameter_values),
  CORE_MEMBER(event_parameter_valid),
  CORE_MEMBER(parameter_block_indices),
  CORE_MEMBER(resolved_parameter_values),
  CORE_MEMBER(resolved_parameter_valid),
  CORE_MEMBER(parameter_cache_prepared),
  CORE_MEMBER(parameter_resolve_due),
  CORE_MEMBER(override_parameter_values),
  CORE_MEMBER(override_parameter_valid),
  CORE_MEMBER(active_events),
  CORE_MEMBER(active_event_count),
  CORE_MEMBER(active_instrument_events),
  CORE_MEMBER(active_instrument_event_count),
  CORE_MEMBER(instrument_event_indices),
  CORE_MEMBER(instrument_event_counts),
  CORE_MEMBER(native_instrument_events),
  CORE_MEMBER(active_source_indices),
  CORE_MEMBER(active_source_ranges),
  CORE_MEMBER(root_source_range),
  CORE_MEMBER(node_fade_start),
  CORE_MEMBER(node_dips),
  CORE_MEMBER(node_folds),
  CORE_MEMBER(node_blends),
  CORE_MEMBER(mixer_latches),
  CORE_MEMBER(mixer_ramps),
  CORE_MEMBER(edge_ramps),
  CORE_MEMBER(edge_ramp_bank),
  CORE_MEMBER(mixer_solo_frames),
  CORE_MEMBER(instrument_runtime),
  CORE_MEMBER(instrument_config_slots),
  CORE_MEMBER(prepared_instrument_configs),
  CORE_MEMBER(published_instrument_configs),
  CORE_MEMBER(instrument_validation_storage),
};
#undef CORE_MEMBER

constexpr std::size_t stage_buffer_bytes(const uint32_t frames) {
  return sizeof(float) * core_internal::kGraphStageCount * core_internal::kMaximumGraphNodes * 2u * frames;
}

// Names the block a heap allocation is by its size, which is the formula the allocation site uses.
const char *owner_of(const std::size_t bytes) {
  if (bytes == sizeof(core_internal::Core)) return "Core object (new Core)";
  if (bytes == 2 * sizeof(core_internal::GraphRevision)) return "graph_prepare_scratch (GraphRevision[2])";
  if (bytes == 2 * sizeof(core_internal::Core::StagedProcessorStatePatch)) return "staged_processor_state_patches";
  if (bytes == stage_buffer_bytes(kFramesPerBlock)) return "graph_stage_buffers";
  if (bytes == sizeof(core_internal::InstrumentNodeState) * core_internal::kMaximumLiveNodes) return "instrument_validation_storage (untouched until a node gets events)";
  if (bytes == kSpectralHistoryBytes) return "spectral_histories (one per spectral processor)";
  if (bytes == kSpectralInputBytes) return "spectral_inputs (one per spectral processor)";
  return "unattributed (see phase)";
}

double mib(const std::size_t bytes) { return static_cast<double>(bytes) / (1024.0 * 1024.0); }

void print_members(const std::vector<SizedMember> &members) {
  std::printf("== Core members, sorted by size (sizeof) ==\n%12s %10s  member\n", "bytes", "MiB");
  std::size_t small_bytes = 0;
  std::size_t small_count = 0;
  for (const auto &member : members) {
    if (member.bytes < kReportedBlockBytes) {
      small_bytes += member.bytes;
      ++small_count;
      continue;
    }
    std::printf("%12zu %10.3f  %s\n", member.bytes, mib(member.bytes), member.name);
  }
  std::printf("%12zu %10.3f  (%zu members under 64 KiB)\n", small_bytes, mib(small_bytes), small_count);
}

void print_blocks(const std::vector<HeapBlock> &blocks) {
  std::printf("== Heap blocks >= 64 KiB, sorted by size ==\n%12s %10s %10s  %-14s owner\n", "bytes", "KiB", "MiB", "phase");
  for (const auto &block : blocks) {
    std::printf("%12zu %10zu %10.3f  %-14s %s\n", block.bytes, block.bytes / 1024u, mib(block.bytes), block.phase,
      owner_of(block.bytes));
  }
}

// Tap history rings a prepared graph holds. The old build reserved kTapHistorySlots rings of kMaximumGraphLatencyFrames.
struct TapPrepared {
  const char *graph;
  std::size_t bytes;
};

constexpr std::size_t kOldTapHistoryBytes = sizeof(float) * core_internal::kTapHistorySlots * 2u * kMaximumGraphLatencyFrames;

struct SpectralPrepared {
  uint32_t processors;
  std::size_t bytes;
};

bool write_json(const char *path, const std::vector<SizedMember> &members, std::size_t unlisted,
  const std::vector<HeapBlock> &blocks, const std::vector<SpectralPrepared> &spectral, const std::vector<TapPrepared> &taps) {
  std::FILE *out = std::fopen(path, "w");
  if (out == nullptr) return false;
  std::fprintf(out, "{\"host_frames_per_block\":%u,\"core_bytes\":%zu,\"unlisted_bytes\":%zu,\"core_members\":[",
    kFramesPerBlock, sizeof(core_internal::Core), unlisted);
  for (std::size_t i = 0; i < members.size(); ++i)
    std::fprintf(out, "%s{\"name\":\"%s\",\"bytes\":%zu}", i == 0 ? "" : ",", members[i].name, members[i].bytes);
  std::fprintf(out, "],\"heap_blocks\":[");
  for (std::size_t i = 0; i < blocks.size(); ++i)
    std::fprintf(out, "%s{\"owner\":\"%s\",\"phase\":\"%s\",\"bytes\":%zu}", i == 0 ? "" : ",", owner_of(blocks[i].bytes),
      blocks[i].phase, blocks[i].bytes);
  std::fprintf(out, "],\"spectral_prepared\":[");
  for (std::size_t i = 0; i < spectral.size(); ++i)
    std::fprintf(out, "%s{\"processors\":%u,\"bytes\":%zu}", i == 0 ? "" : ",", spectral[i].processors, spectral[i].bytes);
  std::fprintf(out, "],\"tap_prepared\":[");
  for (std::size_t i = 0; i < taps.size(); ++i)
    std::fprintf(out, "%s{\"graph\":\"%s\",\"bytes\":%zu}", i == 0 ? "" : ",", taps[i].graph, taps[i].bytes);
  std::fprintf(out, "],\"tap_history_bytes_before\":%zu}\n", kOldTapHistoryBytes);
  return std::fclose(out) == 0;
}

}  // namespace

// Replacing the global allocation functions is the only way to see the `new` calls the core makes.
void *operator new(std::size_t bytes) {
  void *block = allocate_block(bytes);
  if (block == nullptr) std::abort();
  return block;
}

void *operator new[](std::size_t bytes) {
  void *block = allocate_block(bytes);
  if (block == nullptr) std::abort();
  return block;
}

void *operator new(std::size_t bytes, const std::nothrow_t &) noexcept { return allocate_block(bytes); }
void *operator new[](std::size_t bytes, const std::nothrow_t &) noexcept { return allocate_block(bytes); }
void operator delete(void *block) noexcept { std::free(block); }
void operator delete[](void *block) noexcept { std::free(block); }
void operator delete(void *block, std::size_t) noexcept { std::free(block); }
void operator delete[](void *block, std::size_t) noexcept { std::free(block); }

namespace {

void write_u32(uint8_t *bytes, const uint32_t offset, const uint32_t value) {
  for (uint32_t byte = 0; byte < 4; ++byte) bytes[offset + byte] = static_cast<uint8_t>(value >> (8u * byte));
}

void write_f32(uint8_t *bytes, const uint32_t offset, const float value) {
  uint32_t bits = 0;
  std::memcpy(&bits, &value, sizeof(bits));
  write_u32(bytes, offset, bits);
}

// Default state bytes of the Delay and Reverb processors, the values the core tests use, in the little-endian
// processor protocol. The report needs valid state so prepare allocates what a real graph allocates.
std::array<uint8_t, DAW_AUDIO_CORE_PROCESSOR_DELAY_STATE_BYTES> delay_state() {
  std::array<uint8_t, DAW_AUDIO_CORE_PROCESSOR_DELAY_STATE_BYTES> bytes{};
  uint8_t *out = bytes.data();
  write_u32(out, 0, 1); write_u32(out, 4, 1); write_u32(out, 8, 1); write_u32(out, 16, 1);
  write_u32(out, 32, 2); write_u32(out, 36, 2);
  write_f32(out, 48, 10.0F); write_f32(out, 52, 10.0F); write_f32(out, 64, 0.5F); write_f32(out, 68, 1.0F);
  write_f32(out, 72, 1000.0F); write_f32(out, 76, 5.0F);
  return bytes;
}

std::array<uint8_t, DAW_AUDIO_CORE_PROCESSOR_REVERB_STATE_BYTES> reverb_state() {
  std::array<uint8_t, DAW_AUDIO_CORE_PROCESSOR_REVERB_STATE_BYTES> bytes{};
  uint8_t *out = bytes.data();
  write_u32(out, 0, 1); write_f32(out, 4, 1.0F); write_f32(out, 8, 1.0F); write_f32(out, 12, 20.0F);
  write_f32(out, 16, 0.5F); write_u32(out, 20, 1); write_f32(out, 24, 5.0F); write_f32(out, 28, 0.3F);
  write_f32(out, 32, 0.5F); write_f32(out, 36, 1.0F); write_f32(out, 40, 0.65F); write_f32(out, 44, 0.75F);
  write_u32(out, 48, DAW_AUDIO_REVERB_DENSITY_HIGH); write_f32(out, 52, 20.0F); write_f32(out, 56, 20000.0F);
  write_f32(out, 60, 200.0F); write_f32(out, 64, 5000.0F); write_f32(out, 68, 100.0F);
  write_u32(out, 72, DAW_AUDIO_REVERB_SMOOTH_FAST); write_u32(out, 88, 1); write_f32(out, 92, 0.3F); write_f32(out, 96, 0.4F);
  write_u32(out, 100, 1); write_u32(out, 104, 1);
  return bytes;
}

std::array<uint8_t, 64> spectral_state() {
  std::array<uint8_t, 64> bytes{};
  uint8_t *out = bytes.data();
  write_u32(out, 0, 1); write_u32(out, 4, 512); write_u32(out, 8, 4); write_u32(out, 12, DAW_AUDIO_SPECTRAL_MODE_GATE);
  write_f32(out, 20, -60.0F); write_f32(out, 24, 1.0F); write_f32(out, 28, 20.0F); write_f32(out, 32, 1.0F);
  write_f32(out, 36, 2.0F); write_f32(out, 40, 0.5F); write_f32(out, 44, 0.25F); write_f32(out, 48, 0.5F);
  write_f32(out, 52, 1.0F); write_f32(out, 56, 1.0F); write_f32(out, 60, -30.0F);
  return bytes;
}

// Prepares a graph with the given number of spectral processors on a core of its own and returns the bytes of spectral
// storage that prepare allocated for it, read from the heap blocks recorded while the prepare ran.
SpectralPrepared prepare_spectral_graph(const daw_audio_core_config &config, const uint32_t processor_count,
  const char *phase, bool &ok) {
  daw_audio_core_handle core = 0;
  ok = daw_audio_core_create(&config, &core) == DAW_AUDIO_CORE_OK;
  const std::array<daw_audio_graph_node_descriptor, 2> nodes{{
    {.id = 1, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0},
    {.id = 3, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 512 * processor_count},
  }};
  const std::array<daw_audio_graph_edge_descriptor, 1> edges{{
    {.id = 1, .from_node_id = 1, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
  }};
  const auto state = spectral_state();
  std::vector<daw_audio_processor_descriptor> processors(processor_count);
  for (uint32_t index = 0; index < processor_count; ++index) {
    processors[index] = {.node_id = 3, .instance_id = index + 1, .kind = DAW_AUDIO_PROCESSOR_KIND_SPECTRAL,
      .state_version = DAW_AUDIO_CORE_PROCESSOR_SPECTRAL_SCHEMA_VERSION, .state_size = static_cast<uint32_t>(state.size()), .bypassed = 0,
      .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .latency_frames = 512, .tail_frames = 0, .parameter_count = 0, .parameter_targets = nullptr, .state = state.data()};
  }
  const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = 1,
    .node_count = static_cast<uint32_t>(nodes.size()), .edge_count = static_cast<uint32_t>(edges.size()),
    .processor_count = processor_count, .nodes = nodes.data(), .edges = edges.data(), .processors = processors.data()};
  const std::size_t first_block = g_heap_block_count;
  begin_window(phase);
  ok = ok && daw_audio_core_prepare_graph(core, &request) == DAW_AUDIO_CORE_OK;
  end_window();
  std::size_t bytes = 0;
  for (std::size_t block = first_block; block < g_heap_block_count; ++block) {
    const std::size_t size = g_heap_blocks[block].bytes;
    if (size == kSpectralHistoryBytes || size == kSpectralInputBytes) bytes += size;
  }
  daw_audio_core_destroy(core);
  return SpectralPrepared{processor_count, bytes};
}

// Prepares and publishes a graph of `source_count` sources, each read through `taps` of the three taps, with the slowest
// source adding `latency` frames so every other source is delayed by that much, and returns the bytes of tap rings held.
std::size_t prepare_tap_graph(const daw_audio_core_config &config, const uint32_t source_count, const uint32_t taps,
  const uint32_t latency, bool &ok) {
  daw_audio_core_handle core = 0;
  ok = daw_audio_core_create(&config, &core) == DAW_AUDIO_CORE_OK;
  std::vector<daw_audio_graph_node_descriptor> nodes;
  std::vector<daw_audio_graph_edge_descriptor> edges;
  const uint32_t tap_kinds[]{DAW_AUDIO_GRAPH_EDGE_POST_FADER, DAW_AUDIO_GRAPH_EDGE_PRE_FADER, DAW_AUDIO_GRAPH_EDGE_PRE_FX};
  for (uint32_t index = 0; index < source_count; ++index) {
    const bool slow = latency != 0 && index + 1 == source_count;
    nodes.push_back({.id = index + 1, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 1, .latency_frames = slow ? latency : 0});
    const uint32_t used = slow ? 1u : taps;
    for (uint32_t tap = 0; tap < used; ++tap) {
      edges.push_back({.id = 1000u * (tap + 1) + index + 1, .from_node_id = index + 1, .to_node_id = 1000, .gain = 1.0F,
        .tap = tap_kinds[tap], .sidechain = 0,
        .pdc_delay_frames = slow ? 0u : latency});
    }
  }
  nodes.push_back({.id = 1000, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
    .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0});
  const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = 1,
    .node_count = static_cast<uint32_t>(nodes.size()), .edge_count = static_cast<uint32_t>(edges.size()),
    .processor_count = 0, .nodes = nodes.data(), .edges = edges.data(), .processors = nullptr};
  ok = ok && daw_audio_core_prepare_graph(core, &request) == DAW_AUDIO_CORE_OK
    && daw_audio_core_publish(core, 1) == DAW_AUDIO_CORE_OK;
  const std::size_t bytes = ok ? core_internal::tap_ring_bytes(*core_internal::to_core(core)) : 0;
  daw_audio_core_destroy(core);
  return bytes;
}

}  // namespace

int main() {
  int failures = 0;
  const auto expect = [&failures](const bool ok, const char *what) {
    if (ok) return;
    ++failures;
    std::fprintf(stderr, "FAIL: %s\n", what);
  };

  const daw_audio_core_config config{
    .abi_version = DAW_AUDIO_CORE_ABI_VERSION,
    .max_frames_per_block = kFramesPerBlock,
    .max_channels = 2,
    .max_assets = DAW_AUDIO_CORE_MAX_ASSETS,
    .sample_rate_hz = 48000,
  };
  daw_audio_core_handle core = 0;
  begin_window("create");
  const daw_audio_core_result created = daw_audio_core_create(&config, &core);
  end_window();
  expect(created == DAW_AUDIO_CORE_OK, "create");

  // The same three-node graph the core tests prepare: two sources and a master, with delayed source edges.
  const std::array<daw_audio_graph_node_descriptor, 3> nodes{{
    {.id = 1, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_MONO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_MONO, .input_bus = 0, .latency_frames = 0},
    {.id = 2, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 1, .latency_frames = 4},
    {.id = 3, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .latency_frames = 0},
  }};
  const std::array<daw_audio_graph_edge_descriptor, 2> edges{{
    {.id = 11, .from_node_id = 1, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 4},
    {.id = 12, .from_node_id = 2, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 0, .pdc_delay_frames = 0},
  }};
  // Each graph is prepared and published as its own revision, in its own phase, so a heap block names the step that
  // allocated it. The processors sit on the master, as the core tests place them.
  const auto prepare_and_publish = [&](const char *phase, const uint32_t revision,
    const daw_audio_processor_descriptor *processors, const uint32_t processor_count) {
    const daw_audio_graph_prepare_request request{
      .abi_version = DAW_AUDIO_CORE_ABI_VERSION,
      .graph_revision = revision,
      .node_count = static_cast<uint32_t>(nodes.size()),
      .edge_count = static_cast<uint32_t>(edges.size()),
      .processor_count = processor_count,
      .nodes = nodes.data(),
      .edges = edges.data(),
      .processors = processors,
    };
    begin_window(phase);
    const daw_audio_core_result prepared = daw_audio_core_prepare_graph(core, &request);
    const daw_audio_core_result published = daw_audio_core_publish(core, revision);
    end_window();
    expect(prepared == DAW_AUDIO_CORE_OK && published == DAW_AUDIO_CORE_OK, phase);
  };
  prepare_and_publish("prepare_graph", 1, nullptr, 0);

  const auto delay_bytes = delay_state();
  const auto reverb_bytes = reverb_state();
  const daw_audio_processor_descriptor delay{
    .node_id = 3, .instance_id = 13, .kind = DAW_AUDIO_PROCESSOR_KIND_DELAY,
    .state_version = DAW_AUDIO_CORE_PROCESSOR_DELAY_SCHEMA_VERSION, .state_size = DAW_AUDIO_CORE_PROCESSOR_DELAY_STATE_BYTES,
    .bypassed = 0, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
    .latency_frames = 0, .tail_frames = 2400, .parameter_count = 0, .parameter_targets = nullptr,
    .state = delay_bytes.data(),
  };
  const daw_audio_processor_descriptor reverb{
    .node_id = 3, .instance_id = 14, .kind = DAW_AUDIO_PROCESSOR_KIND_REVERB,
    .state_version = DAW_AUDIO_CORE_PROCESSOR_REVERB_SCHEMA_VERSION, .state_size = DAW_AUDIO_CORE_PROCESSOR_REVERB_STATE_BYTES,
    .bypassed = 0, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
    .latency_frames = 0, .tail_frames = 106560, .parameter_count = 0, .parameter_targets = nullptr,
    .state = reverb_bytes.data(),
  };
  prepare_and_publish("prepare_delay", 2, &delay, 1);
  prepare_and_publish("prepare_reverb", 3, &reverb, 1);

  std::vector<SizedMember> members(kCoreMembers.begin(), kCoreMembers.end());
  std::sort(members.begin(), members.end(), [](const SizedMember &a, const SizedMember &b) { return a.bytes > b.bytes; });
  std::size_t listed = 0;
  for (const auto &member : members) listed += member.bytes;
  const std::size_t unlisted = sizeof(core_internal::Core) - listed;
  expect(unlisted < 1024, "every Core data member is listed (only padding may remain)");

  std::vector<HeapBlock> blocks(g_heap_blocks.data(), g_heap_blocks.data() + g_heap_block_count);
  std::sort(blocks.begin(), blocks.end(), [](const HeapBlock &a, const HeapBlock &b) { return a.bytes > b.bytes; });
  // Typical and maximum graphs, each prepared on a core of its own after the blocks above were sorted out.
  std::vector<SpectralPrepared> spectral;
  bool spectral_ok = true;
  bool prepared_ok = true;
  for (const uint32_t count : {0u, 3u, DAW_AUDIO_CORE_MAX_PROCESSORS_PER_NODE}) {
    spectral.push_back(prepare_spectral_graph(config, count, count == 0 ? "prepare_spectral_none" : count == 3 ? "prepare_spectral_typical" : "prepare_spectral_maximum", prepared_ok));
    spectral_ok = spectral_ok && prepared_ok;
  }
  expect(spectral_ok, "spectral graphs prepare");
  expect(spectral[0].bytes == 0, "a graph without spectral processors allocates no spectral storage");
  expect(spectral[1].bytes == 3 * (kSpectralHistoryBytes + kSpectralInputBytes), "typical graph allocates three spectral units");
  expect(spectral[2].bytes == DAW_AUDIO_CORE_MAX_PROCESSORS_PER_NODE * (kSpectralHistoryBytes + kSpectralInputBytes),
    "maximum graph allocates the full spectral capacity");
  expect(sizeof(core_internal::Core) < kCoreBytesBudget, "Core holds neither the spectral pools nor the processor and instrument state of its maximum graph");
  // Empty (a master), typical (30 tracks, one slow plug-in) and maximum (every tap read at the largest delay).
  std::vector<TapPrepared> taps;
  bool taps_ok = true;
  bool tap_graph_ok = true;
  taps.push_back({"empty", prepare_tap_graph(config, 0, 1, 0, tap_graph_ok)});
  taps_ok = taps_ok && tap_graph_ok;
  taps.push_back({"typical_30_tracks", prepare_tap_graph(config, 30, 1, 1500, tap_graph_ok)});
  taps_ok = taps_ok && tap_graph_ok;
  taps.push_back({"maximum", prepare_tap_graph(config, 63, 3, kMaximumGraphLatencyFrames, tap_graph_ok)});
  taps_ok = taps_ok && tap_graph_ok;
  expect(taps_ok, "tap graphs prepare and publish");
  expect(taps[0].bytes < 1024u * 1024u, "an empty graph holds under 1 MiB of tap rings");
  expect(taps[1].bytes < 8u * 1024u * 1024u, "a 30-track graph holds under 8 MiB of tap rings");
  expect(taps[2].bytes <= kOldTapHistoryBytes, "no graph holds more tap ring bytes than the old fixed allocation");
  const auto tap_blocks = std::count_if(blocks.begin(), blocks.end(),
    [](const HeapBlock &block) { return block.bytes >= kOldTapHistoryBytes; });
  expect(tap_blocks == 0, "create no longer reserves tap history");

  std::printf("core object: %zu bytes (%.3f MiB), frames per block %u\n", sizeof(core_internal::Core),
    mib(sizeof(core_internal::Core)), kFramesPerBlock);
  print_members(members);
  std::printf("unlisted or padding bytes inside Core: %zu\n", unlisted);
  print_blocks(blocks);
  std::printf("== Tap history rings (old build: %zu bytes %.3f MiB, reserved at create) ==\n", kOldTapHistoryBytes, mib(kOldTapHistoryBytes));
  for (const auto &entry : taps) std::printf("%-20s %12zu bytes %10.3f MiB\n", entry.graph, entry.bytes, mib(entry.bytes));
  std::printf("== Spectral storage prepare allocates ==\n");
  for (const auto &entry : spectral)
    std::printf("%2u spectral processors: %12zu bytes %10.3f MiB\n", entry.processors, entry.bytes, mib(entry.bytes));

  const char *path = std::getenv("DAW_CORE_SIZE_REPORT_JSON");
  if (path == nullptr) path = DAW_CORE_SIZE_REPORT_DEFAULT_PATH;
  expect(write_json(path, members, unlisted, blocks, spectral, taps), "write the JSON report");
  std::printf("wrote %s\n", path);

  daw_audio_core_destroy(core);
  return failures == 0 ? 0 : 1;
}
