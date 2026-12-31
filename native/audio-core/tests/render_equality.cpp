// Renders every built-in effect through everything that can happen to it and prints a hash per case. scripts/compare-renders.ts
// compiles this file against two source trees and compares the lines, so a change meant to keep the sound can be shown to.
// An effect needs only rows in rows(): its parameters and their ranges come from the core's own validation.
//
// Each case is a sequence of random actions of one sort (or all of them), one block after another:
//   steady   nothing moves                      events   values on the first, a middle and the last frame, two on one frame
//   lines    a value on every frame             turns    a line in every other block, so moving and settled blocks alternate
//   tables   parameter blocks, one value per block or per frame, some with events beside them
//   settings settings change between blocks, all of them or one alone, and nothing else moves
//   patches  the same while automation plays
//   bursts   the same with pauses in which every glide ends
//   bypass   Bypass and the device's own switch
//   chain    devices are added, removed, moved and replaced while the old ones fade
//   keys     the keys of the detectors are taken away and routed again, and so is the track they come from
//   taps     the device view opens and closes
//   input    silence, a constant, denormals, the largest and non-finite samples, also while Bypass fades
//   song     stop, start, jump, tempo           all      all of it
// in blocks of 128, 77 and 1 frames and of changing size. What the core answers to an edit is part of the hash.
//
// usage: render_equality [effect ...]            one line per case
//        render_equality --dump <case> <file>    the samples of one case, interleaved floats
#include "../src/audio_core_internal.h"
#include "dsp_harness_rig.h"

#include <algorithm>
#include <bit>
#include <cstdio>
#include <fstream>
#include <string>

namespace {

using namespace harness;

constexpr uint32_t kRate = 48000;
constexpr uint32_t kMaximumBlock = 512;
constexpr uint64_t kTrack = 2;
constexpr uint64_t kKey = 4;

struct Row {
  const char *effect;
  const char *name;
  Fields state;
  // The latency these settings declare, where it is not the default state's.
  int latency = -1;
};

constexpr size_t eq_band(size_t band) { return 24 + band * 24; }

Fields eq_shape(size_t band, uint32_t type, float hz, float gain, float q) {
  const size_t at = eq_band(band);
  return {u(at, 1), u(at + 4, type), f(at + 8, hz), f(at + 12, gain), f(at + 16, q)};
}

Fields eq_curve(size_t first) {
  return eq_shape(first, DAW_AUDIO_EQ_BAND_LOWSHELF, 90.0F, 5.0F, 0.8F) + eq_shape(first + 1, DAW_AUDIO_EQ_BAND_PEAKING, 700.0F, -7.0F, 3.0F)
    + eq_shape(first + 2, DAW_AUDIO_EQ_BAND_HIGHSHELF, 6000.0F, 4.0F, 0.7F);
}

Fields eq_other_curve(size_t first) {
  return eq_shape(first, DAW_AUDIO_EQ_BAND_HIGHPASS_48, 60.0F, 0.0F, 0.7F) + Fields{u(eq_band(first + 1), 0)}
    + eq_shape(first + 2, DAW_AUDIO_EQ_BAND_NOTCH, 3000.0F, 0.0F, 6.0F) + eq_shape(first + 3, DAW_AUDIO_EQ_BAND_BANDPASS, 1500.0F, 0.0F, 0.4F)
    + eq_shape(first + 4, DAW_AUDIO_EQ_BAND_ALLPASS, 400.0F, 0.0F, 1.0F) + eq_shape(first + 7, DAW_AUDIO_EQ_BAND_LOWPASS_48, 15000.0F, 0.0F, 0.7F);
}

const std::vector<Row> &rows() {
  static const std::vector<Row> all = [] {
    const Fields curves = eq_curve(0) + eq_other_curve(8);
    const Fields color{u(12, 1), f(32, 300.0F), f(40, 9.0F), f(44, -9.0F)};
    const Fields swept{f(20, 12.0F), f(28, 3.0F), f(44, 3.0F), f(48, 2.0F), f(16, 0.8F)};
    std::vector<Row> list{
      {"eq", "stereo", eq_curve(0)},
      {"eq", "all types", eq_other_curve(0) + eq_shape(5, DAW_AUDIO_EQ_BAND_LOWPASS, 9000.0F, 0.0F, 1.0F) + eq_shape(6, DAW_AUDIO_EQ_BAND_HIGHPASS, 30.0F, 0.0F, 1.0F)},
      {"eq", "left/right", curves + Fields{u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT)}},
      {"eq", "mid/side, adaptive", curves + Fields{u(4, DAW_AUDIO_EQ_MODE_MID_SIDE), u(8, 1)}},
      {"eq", "mono", curves + Fields{u(4, DAW_AUDIO_EQ_MODE_MONO)}},
      {"eq", "stereo, no Hi-Quality", eq_curve(0) + Fields{u(12, 0)}, 0},
      {"eq", "left/right, no Hi-Quality", curves + Fields{u(12, 0), u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT), u(8, 1)}, 0},
      {"autofilter", "driven, moving", swept},
      {"autofilter", "24 dB high-pass, clip, linked, held", swept + Fields{u(4, 1), u(60, 1), u(68, 1), u(72, 1), u(76, 1)}},
      {"autofilter", "band-pass, synced, detuned", swept + Fields{u(4, 2), u(80, 1), u(88, 1), f(56, 0.3F), u(40, 5)}},
      {"autofilter", "notch, half wet", {u(4, 3), f(24, 0.5F), f(28, -2.0F), u(76, 1)}},
      {"autofilter", "peak, no Hi-Quality", swept + Fields{u(8, 0), u(4, 4), u(68, 1), u(40, 2)}, 0},
      {"autofilter", "24 dB, no Hi-Quality", {u(8, 0), u(60, 1), f(28, 4.0F), u(72, 1)}, 0},
      {"saturator", "colour", color},
      // Differs from the row above in a switch only, so a patch between the two moves nothing else.
      {"saturator", "colour, hard", color + Fields{u(8, DAW_AUDIO_SATURATOR_CURVE_HARD)}},
      {"saturator", "warp, half wet", {u(8, DAW_AUDIO_SATURATOR_CURVE_WARP), f(20, 18.0F), f(28, 0.5F)}},
      {"saturator", "bass, nearly dry", color + Fields{u(8, DAW_AUDIO_SATURATOR_CURVE_BASS), f(28, 0.03F)}},
      {"saturator", "soft post clip, analog", color + Fields{u(8, DAW_AUDIO_SATURATOR_CURVE_ANALOG), u(16, 1), f(20, 20.0F)}, 6},
      {"saturator", "hard post clip, medium", {u(8, DAW_AUDIO_SATURATOR_CURVE_MEDIUM), u(16, 2), f(24, 6.0F), f(28, 0.7F)}, 6},
      {"saturator", "fold, no Hi-Quality", color + Fields{u(4, 0), u(8, DAW_AUDIO_SATURATOR_CURVE_FOLD), f(20, 24.0F)}, 0},
      {"saturator", "hard, soft post clip, no Hi-Quality", {u(4, 0), u(8, DAW_AUDIO_SATURATOR_CURVE_HARD), u(16, 1), f(28, 0.4F)}, 0},
      {"reverb", "shelves and cuts", {f(4, 0.6F), f(16, 0.8F), f(108, -6.0F), f(112, 5.0F), u(116, 1), f(52, 200.0F), u(120, 1), f(56, 6000.0F)}},
      {"reverb", "no reflections, no Chorus, Size jumps", {f(4, 1.0F), f(16, 0.0F), u(88, 0), u(72, 0), f(12, 0.0F), f(8, 0.4F)}},
      {"reverb", "frozen, flat, cut", {f(4, 0.7F), u(76, 1), u(80, 1), u(84, 1), f(108, -9.0F), f(92, 4.0F)}},
      {"reverb", "no Spin, slow Size, narrow", {u(20, 0), u(72, 1), f(40, 0.1F), f(68, 30.0F), f(44, 0.2F), f(32, 0.0F)}},
      {"reverb", "Sparse", {f(4, 0.6F), u(48, 0), f(108, 4.0F)}},
      {"reverb", "Low", {f(4, 0.6F), u(48, 1), u(88, 0)}},
      {"limiter", "driven", {f(24, 14.0F)}},
      {"limiter", "driven, auto release, half linked", {f(24, 14.0F), u(20, 1), f(16, 0.5F)}},
      {"limiter", "driven, unlinked, short release", {f(24, 9.0F), f(16, 0.0F), f(8, 20.0F), f(4, -9.0F)}},
      {"limiter", "6 ms", {f(12, 6.0F), f(24, 14.0F)}, 288},
      {"limiter", "1.5 ms, auto release", {f(12, 1.5F), f(24, 14.0F), u(20, 1)}, 72},
      {"ensemble", "Safe Bass, fast voices, wide", {u(32, 1), f(36, 3.0F), f(44, 300.0F), f(48, 1.6F), f(52, -4.0F)}},
      {"ensemble", "wander, down to no delay", {u(28, 6), f(8, 10.0F), f(12, 12.0F), f(16, 5.0F), f(24, 1.0F)}},
      {"ensemble", "square, no Spread", {u(28, 4), f(20, 0.0F), f(36, 1.0F)}},
      {"chorus", "Vibrato, triangle", {u(28, 1), u(32, 1), f(12, 5.0F)}},
      {"chorus", "Vintage, Safe Bass", {u(28, 2), f(16, 0.5F), f(24, 0.8F), u(36, 1), f(40, 300.0F), f(44, 1.7F), f(48, 3.0F)}},
      {"chorus", "sample and hold, down to no delay", {u(32, 5), f(4, 5.0F), f(8, 10.0F), f(12, 15.0F), f(16, 0.4F)}},
      {"flanger", "high feedback, saw", {f(16, 0.95F), u(32, 2), f(4, 0.1F), f(8, 0.5F), f(12, 3.0F)}},
      {"flanger", "Through-zero, Safe Bass", {u(28, 1), f(16, -0.7F), u(36, 1), f(40, 400.0F), f(8, 3.0F)}, 240},
      {"flanger", "Through-zero, wander", {u(28, 1), u(32, 6), f(12, 7.0F), f(4, 2.0F), f(8, 5.0F)}, 240},
      {"phaser", "12 stages, Spread, Safe Bass", {u(4, 12), f(40, 1.5F), f(44, 0.4F), u(36, 1), f(48, 300.0F), f(52, -3.0F)}},
      {"phaser", "4 stages, high feedback", {u(4, 4), f(20, 0.95F), f(16, 6.0F), u(32, 1), f(28, 1.0F)}},
      {"phaser", "8 stages, sample and hold", {u(4, 8), f(20, -0.8F), u(32, 5), f(16, 15.0F)}},
      {"tremolo", "sine with Shape", {f(12, 1.0F), f(16, 0.9F), f(20, 0.3F), f(36, 0.25F)}},
      {"tremolo", "square, inverted", {f(12, 1.0F), u(4, 4), u(32, 1), f(16, 0.2F), f(8, 15.0F)}},
      {"tremolo", "triangle, synced", {f(12, 0.8F), u(4, 1), u(24, 1), u(28, 10)}},
      {"autopan", "sample and hold with Shape", {u(4, 5), f(16, 0.8F), f(8, 18.0F)}},
      {"autopan", "sine with Shape, synced", {f(16, 0.2F), u(24, 1), u(28, 8), f(36, 0.2F)}},
      {"autopan", "square, synced", {u(4, 4), u(24, 1), u(28, 13)}},
      {"compressor", "peak, linear, 10 ms", {f(4, -40.0F), u(44, 0), u(52, 1), f(40, 10.0F)}, 480},
      {"compressor", "Expand, no auto release", {f(4, -40.0F), u(48, 1), u(20, 0), f(32, 0.6F), f(36, 0.0F)}},
      {"compressor", "Auto Makeup, detector band-pass", {f(4, -45.0F), f(8, 20.0F), u(72, 1), u(56, 1), u(60, 2), f(64, 700.0F)}},
      {"compressor", "peak, hard, detector high-pass", {f(4, -50.0F), u(44, 0), f(12, 0.1F), f(16, 30.0F), f(36, 0.0F), u(56, 1)}},
      {"gate", "Expander, RMS, half linked", {u(4, 1), u(40, 1), f(8, -20.0F), f(44, 0.5F), f(20, 0.0F), f(24, 40.0F)}},
      {"gate", "10 ms, unlinked", {f(36, 10.0F), f(44, 0.0F), f(8, -18.0F), f(20, 2.0F), f(24, 20.0F)}, 480},
      {"gate", "flipped, detector filter, mixed key", {u(60, 1), u(48, 1), u(64, 2), f(52, 600.0F), f(68, 12.0F), f(72, 0.6F), f(8, -24.0F), f(32, -30.0F)}},
      {"delay", "Ping Pong, no filter", {u(8, 1), u(16, 0), f(64, 0.9F), f(68, 0.6F), u(24, 1), u(28, 1), u(32, 0), f(56, 20.0F)}},
      {"delay", "Fade, unlinked, short", {u(4, 0), u(20, 1), f(48, 3.0F), f(52, 40.0F), f(64, 0.8F), f(68, 0.7F)}},
      {"delay", "Jump, frozen", {u(20, 2), u(12, 1), f(48, 60.0F), f(68, 1.0F)}},
      {"delay", "Repitch, loud feedback", {f(48, 5.0F), f(64, 0.95F), f(68, 1.0F), f(72, 3000.0F), f(76, 1.0F)}},
    };
    for (const HarnessEffectState &effect : kHarnessEffectStates) list.push_back({effect.name, "default", {}});
    return list;
  }();
  return all;
}

uint32_t latency_of(const Row &row) { return row.latency >= 0 ? static_cast<uint32_t>(row.latency) : declared_latency(effect_named(row.effect), kRate); }

struct Random {
  uint32_t state;
  uint32_t next() {
    state ^= state << 13;
    state ^= state >> 17;
    state ^= state << 5;
    return state;
  }
  uint32_t below(uint32_t limit) { return next() % limit; }
  bool chance(uint32_t percent) { return below(100) < percent; }
  float unit() { return static_cast<float>(next() >> 8) / 16777216.0F; }
};

// Every parameter of a kind with values its contract takes, spread over the whole range.
struct Parameter {
  uint32_t target;
  std::vector<float> values;
};

std::vector<Parameter> parameters_of(uint32_t kind) {
  std::vector<Parameter> found;
  for (uint32_t target = 1; target < 1024 && found.size() < DAW_AUDIO_CORE_MAX_PROCESSOR_PARAMETERS; ++target) {
    if (!valid_processor_parameter_target(kind, target)) continue;
    Parameter parameter{target, {}};
    for (const float value : {-70.0F, -48.0F, -33.0F, -24.0F, -12.0F, -6.0F, -2.0F, -1.0F, -0.4F, 0.0F, 0.1F, 0.3F, 0.5F, 0.7F, 1.0F, 1.5F, 2.0F, 4.0F, 7.0F,
           12.0F, 20.0F, 35.0F, 70.0F, 150.0F, 300.0F, 700.0F, 1500.0F, 3000.0F, 6000.0F, 12000.0F, 20000.0F, 48000.0F}) {
      if (valid_processor_parameter_value(target, value)) parameter.values.push_back(value);
    }
    if (!parameter.values.empty()) found.push_back(std::move(parameter));
  }
  return found;
}

enum Action : uint32_t { kEvents = 1, kLines = 2, kTurns = 4, kTables = 8, kPatches = 16, kBypass = 32, kChain = 64, kTaps = 128, kInput = 256, kSong = 512, kBursts = 1024, kKeys = 2048 };

struct Sort {
  const char *name;
  uint32_t actions;
};
constexpr std::array<Sort, 15> kSorts{{{"steady", 0}, {"events", kEvents}, {"lines", kLines}, {"turns", kLines | kTurns}, {"tables", kTables},
  {"settings", kPatches}, {"patches", kPatches | kEvents}, {"bursts", kPatches | kEvents | kBursts}, {"bypass", kBypass}, {"chain", kChain}, {"keys", kKeys}, {"taps", kTaps | kEvents}, {"input", kInput | kBypass}, {"song", kSong},
  {"all", kEvents | kLines | kTables | kPatches | kBypass | kChain | kKeys | kTaps | kInput | kSong}}};
constexpr std::array<uint32_t, 4> kBlocks{128, 77, 1, 0};  // 0: a new size every block

enum class Keys { kRouted, kNotRouted, kNoKeyTrack };

struct Device {
  uint64_t id;
  const Row *row;
  std::vector<uint8_t> state;
  bool bypassed = false;
  std::vector<Parameter> parameters;
  std::vector<uint32_t> targets;
};

class Track {
 public:
  explicit Track(const Row &row) {
    const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = kMaximumBlock, .max_channels = 2,
      .max_assets = 1, .sample_rate_hz = kRate};
    if (daw_audio_core_create(&config, &core_) != DAW_AUDIO_CORE_OK) std::abort();
    const auto named = [](const char *effect) { return std::find_if(rows().begin(), rows().end(), [&](const Row &r) { return std::strcmp(r.effect, effect) == 0; }); };
    devices = {device(*named("utility")), device(row), device(row), device(*named("compressor"))};
    if (publish(devices) != DAW_AUDIO_CORE_OK) {
      std::fprintf(stderr, "%s, %s: not accepted\n", row.effect, row.name);
      std::exit(1);
    }
    song(true, 0, 120.0);
  }
  ~Track() { daw_audio_core_destroy(core_); }
  Track(const Track &) = delete;
  Track &operator=(const Track &) = delete;

  Device device(const Row &row) {
    const HarnessEffectState &effect = effect_named(row.effect);
    Device made{++last_id_, &row, with_fields(effect.bytes, row.state), false, parameters_of(effect.kind), {}};
    for (const Parameter &parameter : made.parameters) made.targets.push_back(parameter.target);
    return made;
  }

  // A new graph with these devices, on the track beside a key track that feeds the detectors.
  uint32_t publish(const std::vector<Device> &next) {
    std::vector<daw_audio_processor_descriptor> processors;
    std::vector<daw_audio_graph_edge_descriptor> edges{
      {.id = 1, .from_node_id = kTrack, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER}};
    uint32_t latency = 0;
    for (const Device &item : next) {
      const HarnessEffectState &effect = effect_named(item.row->effect);
      latency += latency_of(*item.row);
      processors.push_back({.node_id = kTrack, .instance_id = item.id, .kind = effect.kind, .state_version = effect.schema_version,
        .state_size = static_cast<uint32_t>(item.state.size()), .bypassed = item.bypassed ? 1U : 0U, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .latency_frames = latency_of(*item.row), .tail_frames = 0,
        .parameter_count = static_cast<uint32_t>(item.targets.size()), .parameter_targets = item.targets.empty() ? nullptr : item.targets.data(),
        .state = item.state.data()});
      if ((effect.kind == DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR || effect.kind == DAW_AUDIO_PROCESSOR_KIND_GATE) && item.id % 2 == 0 && keys == Keys::kRouted) {
        edges.push_back({.id = 100 + item.id, .from_node_id = kKey, .to_node_id = kTrack, .target_processor_id = item.id, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER,
          .sidechain = 1});
      }
    }
    if (keys != Keys::kNoKeyTrack) {
      edges.push_back({.id = 2, .from_node_id = kKey, .to_node_id = 3, .gain = 0.5F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .pdc_delay_frames = latency});
    }
    const auto node = [](uint64_t id, uint32_t kind, uint32_t bus, uint32_t frames) {
      return daw_audio_graph_node_descriptor{.id = id, .kind = kind, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = bus, .latency_frames = frames};
    };
    std::vector<daw_audio_graph_node_descriptor> nodes{node(kTrack, DAW_AUDIO_GRAPH_NODE_SOURCE, 0, latency), node(3, DAW_AUDIO_GRAPH_NODE_MASTER, 0, 0)};
    if (keys != Keys::kNoKeyTrack) nodes.insert(nodes.begin() + 1, node(kKey, DAW_AUDIO_GRAPH_NODE_SOURCE, 1, 0));
    const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = revision_ + 1,
      .node_count = static_cast<uint32_t>(nodes.size()), .edge_count = static_cast<uint32_t>(edges.size()), .processor_count = static_cast<uint32_t>(processors.size()),
      .nodes = nodes.data(), .edges = edges.data(), .processors = processors.empty() ? nullptr : processors.data()};
    uint32_t result = daw_audio_core_prepare_graph(core_, &request);
    if (result == DAW_AUDIO_CORE_OK) result = daw_audio_core_publish(core_, revision_ + 1);
    if (result != DAW_AUDIO_CORE_OK) return result;
    ++revision_;
    devices = next;
    return result;
  }

  uint32_t patch(size_t index, const std::vector<uint8_t> &state, bool bypassed) {
    Device &item = devices[index];
    const HarnessEffectState &effect = effect_named(item.row->effect);
    const daw_audio_processor_state_patch patch{.graph_revision = revision_, .node_id = kTrack, .instance_id = item.id, .kind = effect.kind,
      .state_version = effect.schema_version, .state_size = static_cast<uint32_t>(state.size()), .bypassed = bypassed ? 1U : 0U,
      .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .parameter_count = static_cast<uint32_t>(item.targets.size()), .latency_frames = latency_of(*item.row),
      .parameter_targets = item.targets.empty() ? nullptr : item.targets.data(), .state = state.data()};
    uint32_t result = daw_audio_core_stage_processor_state_patch(core_, &patch);
    if (result == DAW_AUDIO_CORE_OK) result = daw_audio_core_apply_staged_processor_state_patch(core_);
    if (result == DAW_AUDIO_CORE_OK) {
      item.state = state;
      item.bypassed = bypassed;
    }
    return result;
  }

  void song(bool running, int64_t frame, double tempo) {
    const daw_audio_transport_state transport{.epoch = 1, .running = running ? 1U : 0U, .frame = frame, .tempo_bpm = tempo};
    if (daw_audio_core_set_transport(core_, &transport) != DAW_AUDIO_CORE_OK) std::abort();
  }

  void tap(bool open) {
    tapped_ = open;
    if (daw_audio_core_set_device_tap_node(core_, open ? kTrack : 0) != DAW_AUDIO_CORE_OK) std::abort();
  }
  bool tapped() const { return tapped_; }
  const daw_audio_device_tap_block *tap_block() const { return daw_audio_core_device_tap(core_); }

  uint32_t process(const float *const *inputs, uint32_t frames, const std::vector<daw_audio_processor_event> &events,
    const std::vector<daw_audio_processor_parameter_block> &tables, float *const *outputs) {
    const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = frames, .channel_count = 2,
      .input_bus_count = 2, .inputs = inputs, .outputs = outputs, .graph_revision = revision_,
      .parameter_block_count = static_cast<uint32_t>(tables.size()), .parameter_blocks = tables.empty() ? nullptr : tables.data(),
      .event_count = static_cast<uint32_t>(events.size()), .events = events.empty() ? nullptr : events.data()};
    return daw_audio_core_process(core_, &block);
  }

  std::vector<Device> devices;
  Keys keys = Keys::kRouted;

 private:
  daw_audio_core_handle core_ = 0;
  uint32_t revision_ = 0;
  uint64_t last_id_ = 0;
  bool tapped_ = false;
};

struct Hash {
  uint64_t value = 0xcbf29ce484222325ULL;
  void add(uint32_t word) {
    value = (value ^ word) * 0x100000001b3ULL;
    value ^= value >> 29;
  }
  void add(float sample) { add(std::bit_cast<uint32_t>(sample)); }
};

struct Signal {
  Random random;
  uint32_t kind = 0;
  uint64_t frame = 0;

  float next(uint32_t channel) {
    const double time = static_cast<double>(frame) / kRate;
    const float hit = static_cast<float>(std::exp(-std::fmod(time, 0.11) * 40.0));
    const float tone = 0.4F * hit * static_cast<float>(std::sin(2.0 * 3.14159265358979 * (channel % 2 == 0 ? 220.0 : 331.0) * time));
    const float noise = random.unit() * 2.0F - 1.0F;
    switch (kind) {
      case 1: return 0.0F;
      case 2: return 0.25F;
      case 3: return noise * 1.0e-39F;
      case 4: return noise * 1.0e37F;
      case 5: return random.chance(1) ? INFINITY : tone;
      case 6: return random.chance(1) ? NAN : tone;
      case 7: return -0.0F;
      case 8: return noise * 3.4e38F;
      default: return tone + 0.3F * hit * noise;
    }
  }
};

// `state` with one of the settings in which `other` differs, so that nothing else moves with it.
std::vector<uint8_t> with_one_setting(std::vector<uint8_t> state, const std::vector<uint8_t> &other, Random &random) {
  std::vector<size_t> differing;
  for (size_t at = 0; at < state.size(); at += 4) if (std::memcmp(&state[at], &other[at], 4) != 0) differing.push_back(at);
  if (differing.empty()) return state;
  const size_t at = differing[random.below(static_cast<uint32_t>(differing.size()))];
  std::memcpy(&state[at], &other[at], 4);
  return state;
}

uint64_t render(const Row &row, const Sort &sort, uint32_t size, std::vector<float> *samples) {
  Track track(row);
  Random random{0x9E3779B9U ^ (sort.actions * 2654435761U) ^ (size * 40503U)};
  Signal signal{{0x51ED270BU}};
  Hash hash;
  std::vector<const Row *> siblings;
  for (const Row &other : rows()) if (std::strcmp(other.effect, row.effect) == 0) siblings.push_back(&other);
  const bool bursts = (sort.actions & kBursts) != 0;
  const uint32_t total = size == 1 ? 4000 : bursts ? 120000 : 40000;
  // Bursts stay with three neighbouring parameters, so that the last glide to end is one of theirs.
  const uint32_t focus = 3 * random.below(3);
  uint32_t block = 0;
  const auto wants = [&](uint32_t action, uint32_t percent) {
    return (sort.actions & action) != 0 && (!bursts || block % 80 < 8) && random.chance(bursts ? 4 * percent : percent);
  };
  for (uint32_t done = 0; done < total; ++block) {
    const uint32_t frames = size != 0 ? size : 1 + (random.chance(30) ? random.below(kMaximumBlock) : random.below(200));
    // Rates are per block, so a run of one-frame blocks has as many edits as one of long blocks.
    if (wants(kChain, 6)) {
      std::vector<Device> next = track.devices;
      const uint32_t edit = random.below(4);
      const size_t at = next.empty() ? 0 : random.below(static_cast<uint32_t>(next.size()));
      const Row &added = random.chance(70) ? *siblings[random.below(static_cast<uint32_t>(siblings.size()))] : rows()[random.below(static_cast<uint32_t>(rows().size()))];
      if ((edit == 0 || next.empty()) && next.size() < 6) next.insert(next.begin() + static_cast<std::ptrdiff_t>(at), track.device(added));
      else if (edit == 1) next.erase(next.begin() + static_cast<std::ptrdiff_t>(at), next.begin() + static_cast<std::ptrdiff_t>(std::min(next.size(), at + 1 + random.below(2))));
      else if (edit == 2) std::swap(next[at], next[random.below(static_cast<uint32_t>(next.size()))]);
      else next[at] = track.device(added);
      hash.add(track.publish(next));
    }
    if (wants(kKeys, 8)) {
      track.keys = std::array{Keys::kRouted, Keys::kRouted, Keys::kNotRouted, Keys::kNoKeyTrack}[random.below(4)];
      hash.add(track.publish(std::vector<Device>(track.devices)));
    }
    if (!track.devices.empty()) {
      const size_t at = random.below(static_cast<uint32_t>(track.devices.size()));
      const Device &item = track.devices[at];
      if (wants(kPatches, 8)) {
        std::vector<const Row *> fitting;
        for (const Row &other : rows()) if (std::strcmp(other.effect, item.row->effect) == 0 && latency_of(other) == latency_of(*item.row)) fitting.push_back(&other);
        const Row &other = *fitting[random.below(static_cast<uint32_t>(fitting.size()))];
        std::vector<uint8_t> state = with_fields(effect_named(other.effect).bytes, other.state);
        if (random.chance(50)) state = with_one_setting(item.state, state, random);
        hash.add(track.patch(at, state, item.bypassed));
      }
      if (wants(kBypass, 5)) {
        if (random.chance(50)) hash.add(track.patch(at, item.state, !item.bypassed));
        else hash.add(track.patch(at, with_fields(item.state, {u(0, item.state[0] == 0 ? 1U : 0U)}), item.bypassed));
      }
    }
    if (wants(kTaps, 10)) track.tap(!track.tapped());
    if (wants(kSong, 5)) track.song(random.chance(60), random.below(2000000), 60.0 + random.below(120));
    if (wants(kInput, 8)) signal.kind = random.below(9);

    std::vector<daw_audio_processor_event> events;
    std::array<std::vector<float>, 8> table_values;
    std::array<std::vector<uint32_t>, 8> table_targets;
    std::vector<daw_audio_processor_parameter_block> tables;
    for (size_t index = 0; index < track.devices.size() && index < table_values.size(); ++index) {
      const Device &item = track.devices[index];
      if (item.parameters.empty()) continue;
      // Half of the values go to the first few parameters, so that changes to the same thing meet.
      const auto pick = [&]() -> const Parameter & {
        const uint32_t count = static_cast<uint32_t>(item.parameters.size());
        if (bursts) return item.parameters[(focus + random.below(3)) % count];
        return item.parameters[random.below(random.chance(50) ? std::min(count, 9U) : count)];
      };
      const auto value = [&](const Parameter &parameter) { return parameter.values[random.below(static_cast<uint32_t>(parameter.values.size()))]; };
      const auto put = [&](const Parameter &parameter, uint32_t frame, float to) {
        events.push_back({.processor_instance_id = item.id, .parameter_target = parameter.target, .frame_offset = frame, .value = to});
      };
      const bool line_block = (sort.actions & kTurns) == 0 || block % 2 == 0;
      if (line_block && wants(kLines, index == 1 ? 60 : 10) && events.size() + frames <= 200) {
        const Parameter &parameter = pick();
        const float from = value(parameter), to = value(parameter);
        for (uint32_t frame = 0; frame < frames; ++frame) {
          const float at = from + (to - from) * static_cast<float>(frame) / static_cast<float>(frames);
          put(parameter, frame, valid_processor_parameter_value(parameter.target, at) ? at : from);
        }
      } else if (wants(kEvents, 25) && events.size() < 200) {
        const uint32_t middle = random.below(frames);
        std::array<uint32_t, 4> at{0, middle, middle, frames - 1};
        for (const uint32_t frame : at) {
          if (!random.chance(60)) continue;
          const Parameter &parameter = pick();
          put(parameter, frame, value(parameter));
        }
      } else if (wants(kTables, 40)) {
        const uint32_t count = random.chance(50) ? 1U : frames;
        const Parameter &parameter = pick();
        table_targets[index] = {parameter.target};
        const float held = value(parameter);
        for (uint32_t frame = 0; frame < count; ++frame) table_values[index].push_back(random.chance(20) ? value(parameter) : held);
        tables.push_back({.processor_instance_id = item.id, .frame_count = count, .parameter_count = 1,
          .parameter_targets = table_targets[index].data(), .values = table_values[index].data()});
        for (uint32_t frame = random.below(frames); frame < frames && events.size() < 200 && random.chance(60); ++frame) {
          const Parameter &other = pick();
          put(other, frame, value(other));
        }
      }
    }
    std::stable_sort(events.begin(), events.end(), [](const auto &a, const auto &b) {
      return std::pair(a.processor_instance_id, a.frame_offset) < std::pair(b.processor_instance_id, b.frame_offset);
    });

    std::array<std::array<float, kMaximumBlock>, 4> in;
    std::array<std::array<float, kMaximumBlock>, 2> out{};
    for (uint32_t frame = 0; frame < frames; ++frame, ++signal.frame) for (uint32_t channel = 0; channel < 4; ++channel) in[channel][frame] = signal.next(channel);
    const float *inputs[]{in[0].data(), in[1].data(), in[2].data(), in[3].data()};
    float *outputs[]{out[0].data(), out[1].data()};
    hash.add(track.process(inputs, frames, events, tables, outputs));
    for (uint32_t frame = 0; frame < frames; ++frame) {
      hash.add(out[0][frame]);
      hash.add(out[1][frame]);
      if (samples != nullptr) samples->insert(samples->end(), {out[0][frame], out[1][frame]});
    }
    if (track.tapped()) {
      const daw_audio_device_tap_block &view = *track.tap_block();
      hash.add(view.stage_count);
      for (uint32_t stage = 0; stage < view.stage_count; ++stage) {
        const auto &levels = view.stages[stage];
        for (uint32_t channel = 0; channel < 2; ++channel) {
          for (const float level : {levels.input_mean_square[channel], levels.output_mean_square[channel], levels.input_peak[channel], levels.output_peak[channel]}) hash.add(level);
        }
        hash.add(levels.gain_reduction_db);
      }
    }
    done += frames;
  }
  return hash.value;
}

std::string case_name(const Row &row, const Sort &sort, uint32_t size) {
  return std::string(row.effect) + ": " + row.name + " | " + sort.name + " | " + (size == 0 ? std::string("mixed") : std::to_string(size));
}

}  // namespace

int main(int argc, char **argv) {
  const std::string dumped = argc == 4 && std::strcmp(argv[1], "--dump") == 0 ? argv[2] : "";
  for (const Row &row : rows()) {
    if (dumped.empty() && argc > 1 && std::none_of(argv + 1, argv + argc, [&](const char *name) { return std::strcmp(name, row.effect) == 0; })) continue;
    for (const Sort &sort : kSorts) {
      for (const uint32_t size : kBlocks) {
        const std::string name = case_name(row, sort, size);
        if (!dumped.empty() && dumped != name) continue;
        std::vector<float> samples;
        const uint64_t hash = render(row, sort, size, dumped.empty() ? nullptr : &samples);
        if (dumped.empty()) std::printf("%016llx %s\n", static_cast<unsigned long long>(hash), name.c_str());
        else std::ofstream(argv[3], std::ios::binary).write(reinterpret_cast<const char *>(samples.data()), static_cast<std::streamsize>(samples.size() * sizeof(float)));
      }
    }
  }
  return 0;
}
