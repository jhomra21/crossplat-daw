// Every switch and mode of every built-in effect, driven the same way: sound, the switch moves, silence, the switch moves back.
// What the effect held of the sound may not come out then. One ctest per effect (argv[1]). The ways it could go wrong:
//   leftovers   a part that stood still while it was switched off gives back old sound, or acts on new sound with an old level
//   ignored     a switch that moves while the effect runs changes nothing, or something else than starting with it
//
// Some effects sound on silence and others only change a gain, so the output is not compared with zero but with a twin that
// hears the same sound and moves the same switches, the first one only after the sound has died away. Both run every frame, so
// their LFOs and noise agree, and whatever parts them is left over from the sound.
#include "../src/audio_core_internal.h"
#include "dsp_harness_rig.h"

#include <cstdio>
#include <cstring>

namespace {

using namespace harness;

constexpr uint32_t kRate = 48000;
constexpr uint32_t kBlock = 128;
constexpr double kSoundPeak = 0.5;
// Relative to the peak of the sound. The rests of a decay that ends in single precision stay well below it.
constexpr double kLimitDb = -120.0;
constexpr double kSameDb = -80.0;

struct Field {
  size_t offset;
  bool real;
  float value;
};

constexpr Field u(size_t offset, uint32_t value) { return {offset, false, static_cast<float>(value)}; }
constexpr Field f(size_t offset, float value) { return {offset, true, value}; }

using Fields = std::vector<Field>;

struct Switch {
  const char *effect;
  const char *name;
  Fields setup;
  Fields one;
  Fields other;
  // Why old sound comes back where it should: the levels are printed and not judged.
  const char *intended = nullptr;
  // What the effect runs with before `one` and `other`, while a sound plays.
  Fields first = {};
  // Why a device switched to a position does not match one that started in it.
  const char *parts = nullptr;
};

std::vector<uint8_t> state_of(const Switch &row, const Fields &position) {
  std::vector<uint8_t> bytes = effect_named(row.effect).bytes;
  for (const Fields *fields : {&row.setup, &position}) {
    for (const Field &field : *fields) {
      if (field.real) put_f32(bytes, field.offset, field.value);
      else put_u32(bytes, field.offset, static_cast<uint32_t>(field.value));
    }
  }
  return bytes;
}

constexpr size_t eq_band(size_t band) { return 24 + band * 24; }

// A band that rings: its frequency, gain and Q.
Fields eq_ring(size_t band, uint32_t type, float hz) {
  const size_t at = eq_band(band);
  return {u(at, 1), u(at + 4, type), f(at + 8, hz), f(at + 12, 9.0F), f(at + 16, 2.0F)};
}

Fields operator+(Fields left, const Fields &right) {
  left.insert(left.end(), right.begin(), right.end());
  return left;
}

std::vector<Switch> switches() {
  const Fields eq_plain{u(12, 0), u(eq_band(0), 0)};
  const Fields eq_two = eq_plain + eq_ring(0, DAW_AUDIO_EQ_BAND_PEAKING, 100.0F) + eq_ring(8, DAW_AUDIO_EQ_BAND_PEAKING, 150.0F);
  const Fields color{u(12, 1), f(32, 200.0F), f(40, 9.0F), f(44, -9.0F)};
  const Fields chorus{f(16, 0.3F), f(24, 1.0F), f(40, 200.0F)};
  const Fields phaser{f(28, 1.0F), f(48, 200.0F)};
  const Fields ensemble{f(24, 1.0F), f(44, 200.0F)};
  const Fields gate{f(8, -20.0F), f(52, 100.0F), f(56, 2.0F)};
  const Fields compressor{f(4, -30.0F), f(64, 100.0F), f(68, 2.0F), f(8, 8.0F), u(20, 0)};
  const Fields delay{u(16, 0), f(64, 0.1F), f(68, 1.0F), u(24, 0), u(28, 0), f(48, 130.0F), f(52, 170.0F), f(72, 300.0F), f(76, 1.0F)};
  const Fields reverb{f(4, 1.0F), f(8, 0.3F), f(16, 0.5F), f(52, 200.0F), f(56, 2000.0F), f(60, 400.0F), f(64, 2000.0F), f(108, -12.0F), f(112, -12.0F),
    u(100, 0), u(104, 0), u(116, 0), u(120, 0)};
  const Fields filter{u(8, 0), f(12, 150.0F), f(16, 0.6F), f(20, 6.0F), f(28, 2.0F), f(48, 1.0F)};
  const Fields lofi{f(8, 9000.0F), u(4, 24), f(16, -120.0F)};
  const Fields spectral{f(56, 1.0F)};
  std::vector<Switch> rows{
    {"utility", "Phase L", {}, {u(8, 1)}, {u(8, 0)}},
    {"utility", "Mono", {}, {u(16, 1)}, {u(16, 0)}},
    {"utility", "Mid/Side matrix", {}, {u(28, 1)}, {u(28, 2)}},
    {"utility", "Channel Mode", {}, {u(32, 1)}, {u(32, 3)}},
    {"utility", "Mute", {}, {u(40, 1)}, {u(40, 0)}},
    {"utility", "Width mode", {f(24, 1.5F), f(48, 0.5F)}, {u(44, 1)}, {u(44, 0)}},
    {"utility", "DC", {}, {u(36, 1)}, {u(36, 0)}},
    {"utility", "Bass Mono", {f(56, 200.0F)}, {u(52, 1)}, {u(52, 0)}},
    {"utility", "Bass Mono Audition", {u(52, 1), f(56, 200.0F)}, {u(60, 1)}, {u(60, 0)}},

    {"saturator", "Color", color, {u(12, 1)}, {u(12, 0)}},
    {"saturator", "Hi-Quality", color, {u(4, 1)}, {u(4, 0)}},
    {"saturator", "Post Clip, Hi-Quality", {}, {u(16, 1)}, {u(16, 0)}},
    {"saturator", "Post Clip", {u(4, 0)}, {u(16, 2)}, {u(16, 0)}},
    {"saturator", "Curve", {}, {u(8, DAW_AUDIO_SATURATOR_CURVE_WARP)}, {u(8, DAW_AUDIO_SATURATOR_CURVE_CLIP)}},

    {"eq", "Hi-Quality", eq_two, {u(12, 1)}, {u(12, 0)}},
    {"eq", "Adaptive Q", eq_two, {u(8, 1)}, {u(8, 0)}},
    {"eq", "Stereo to L/R", eq_two, {u(4, DAW_AUDIO_EQ_MODE_STEREO)}, {u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT)}},
    {"eq", "Stereo to M/S", eq_two, {u(4, DAW_AUDIO_EQ_MODE_STEREO)}, {u(4, DAW_AUDIO_EQ_MODE_MID_SIDE)}},
    {"eq", "Mono to L/R", eq_two, {u(4, DAW_AUDIO_EQ_MODE_MONO)}, {u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT)}},
    {"eq", "Stereo to L/R, right band off", eq_plain + eq_ring(0, DAW_AUDIO_EQ_BAND_PEAKING, 100.0F) + Fields{u(eq_band(8), 0)},
      {u(4, DAW_AUDIO_EQ_MODE_STEREO)}, {u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT)}},
    {"eq", "L/R to M/S", eq_two, {u(4, DAW_AUDIO_EQ_MODE_LEFT_RIGHT)}, {u(4, DAW_AUDIO_EQ_MODE_MID_SIDE)}},

    {"chorus", "Safe Bass", chorus, {u(36, 1)}, {u(36, 0)}},
    {"chorus", "Mode Vintage to Chorus", chorus, {u(28, 2)}, {u(28, 0)}},
    {"chorus", "Mode Vintage to Vibrato", chorus, {u(28, 2)}, {u(28, 1)}},
    {"chorus", "Mode Chorus to Vibrato", chorus, {u(28, 0)}, {u(28, 1)}},
    {"chorus", "Waveform", chorus, {u(32, 1)}, {u(32, 4)}},
    {"flanger", "Safe Bass", chorus, {u(36, 1)}, {u(36, 0)}},
    {"flanger", "Mode Through-zero", chorus, {u(28, 1)}, {u(28, 0)}},
    {"flanger", "Waveform", chorus, {u(32, 1)}, {u(32, 4)}},
    {"phaser", "Safe Bass", phaser, {u(36, 1)}, {u(36, 0)}},
    {"phaser", "Stages", phaser, {u(4, 12)}, {u(4, 4)}},
    {"phaser", "Waveform", phaser, {u(32, 1)}, {u(32, 4)}},
    {"ensemble", "Safe Bass", ensemble, {u(32, 1)}, {u(32, 0)}},
    {"ensemble", "Waveform", ensemble, {u(28, 1)}, {u(28, 4)}},
    {"tremolo", "Sync", {}, {u(24, 1)}, {u(24, 0)}, nullptr, {}, "a free LFO stands elsewhere than one that ran on the song"},
    {"tremolo", "Invert", {}, {u(32, 1)}, {u(32, 0)}},
    {"tremolo", "Waveform", {}, {u(4, 1)}, {u(4, 4)}},
    {"autopan", "Sync", {}, {u(24, 1)}, {u(24, 0)}, nullptr, {}, "a free LFO stands elsewhere than one that ran on the song"},
    {"autopan", "Invert", {}, {u(32, 1)}, {u(32, 0)}},
    {"autopan", "Waveform", {}, {u(4, 1)}, {u(4, 4)}},

    {"gate", "Mode", gate, {u(4, 1)}, {u(4, 0)}},
    {"gate", "Detector", gate, {u(40, 1)}, {u(40, 0)}},
    {"gate", "Flip", gate, {u(60, 1)}, {u(60, 0)}},
    {"gate", "Sidechain filter", gate, {u(48, 1)}, {u(48, 0)}},
    {"gate", "Sidechain filter type", gate + Fields{u(48, 1)}, {u(64, 1)}, {u(64, 0)}},
    {"gate", "Lookahead", gate, {f(36, 10.0F)}, {f(36, 0.0F)}},
    {"compressor", "Auto Release", compressor, {u(20, 1)}, {u(20, 0)}},
    {"compressor", "Detector", compressor, {u(44, 1)}, {u(44, 0)}},
    {"compressor", "Expand", compressor, {u(48, 1)}, {u(48, 0)}},
    {"compressor", "Envelope", compressor, {u(52, 1)}, {u(52, 0)}},
    {"compressor", "Sidechain filter", compressor, {u(56, 1)}, {u(56, 0)}},
    {"compressor", "Sidechain filter type", compressor + Fields{u(56, 1)}, {u(60, 1)}, {u(60, 0)}},
    {"compressor", "Auto Makeup", compressor, {u(72, 1)}, {u(72, 0)}},
    {"compressor", "Lookahead", compressor, {f(40, 10.0F)}, {f(40, 0.0F)}},
    {"limiter", "Auto Release", {f(24, 12.0F)}, {u(20, 1)}, {u(20, 0)}, "the released gain comes to rest just under 1"},
    {"limiter", "Lookahead", {f(24, 12.0F)}, {f(12, 6.0F)}, {f(12, 1.5F)}},

    {"delay", "Link", delay, {u(4, 1)}, {u(4, 0)}},
    {"delay", "Ping Pong", delay, {u(8, 1)}, {u(8, 0)}},
    {"delay", "Freeze", delay, {u(12, 1)}, {u(12, 0)}, "Freeze holds the loop"},
    {"delay", "Filter", delay, {u(16, 1)}, {u(16, 0)}},
    {"delay", "Smoothing", delay, {u(20, 0)}, {u(20, 1)}},
    {"delay", "Sync", delay, {u(24, 1), u(28, 1)}, {u(24, 0), u(28, 0)}},

    {"reverb", "Lo Cut", reverb, {u(116, 1)}, {u(116, 0)}},
    {"reverb", "Hi Cut", reverb, {u(120, 1)}, {u(120, 0)}},
    {"reverb", "Low shelf", reverb, {u(100, 1)}, {u(100, 0)}},
    {"reverb", "High shelf", reverb, {u(104, 1)}, {u(104, 0)}},
    {"reverb", "Chorus", reverb + Fields{f(92, 2.0F)}, {u(88, 1)}, {u(88, 0)}},
    {"reverb", "Spin", reverb, {u(20, 1)}, {u(20, 0)}},
    {"reverb", "Smooth", reverb, {u(72, 1)}, {u(72, 0)}},
    {"reverb", "Density", reverb, {u(48, 3)}, {u(48, 0)}, nullptr, {}, "a patch cannot resize the network; a new graph does"},
    {"reverb", "Freeze", reverb, {u(76, 1)}, {u(76, 0)}, "Freeze holds the tail"},
    {"reverb", "Flat", reverb, {u(80, 1)}, {u(80, 0)}},
    {"reverb", "Cut", reverb, {u(84, 1)}, {u(84, 0)}},

    {"spectral", "FFT size", spectral + Fields{u(12, 0)}, {u(4, 512)}, {u(4, 2048)}},
    {"spectral", "Overlap", spectral + Fields{u(12, 0)}, {u(8, 2)}, {u(8, 4)}},
    {"spectral", "Freeze", spectral + Fields{u(12, 0)}, {f(16, 1.0F)}, {f(16, 0.0F)}, "Freeze holds the spectrum"},
    {"spectral", "Learn", spectral + Fields{u(12, 5), f(48, 1.0F)}, {f(52, 1.0F)}, {f(52, 0.0F)}, "Learn keeps the noise profile"},

    {"autofilter", "Hi-Quality", filter, {u(8, 1)}, {u(8, 0)}},
    {"autofilter", "Slope", filter, {u(60, 1)}, {u(60, 0)}},
    {"autofilter", "Clip", filter, {u(68, 1)}, {u(68, 0)}},
    {"autofilter", "Clip, Hi-Quality", filter + Fields{u(8, 1)}, {u(68, 1)}, {u(68, 0)}},
    {"autofilter", "Drive at 0", filter + Fields{u(8, 1)}, {f(20, 12.0F)}, {f(20, 0.0F)}},
    {"autofilter", "Envelope Hold", filter, {u(72, 1)}, {u(72, 0)}},
    {"autofilter", "Envelope Link", filter, {u(76, 1)}, {u(76, 0)}},
    {"autofilter", "LFO Sync", filter, {u(80, 1)}, {u(80, 0)}, nullptr, {}, "a free LFO stands elsewhere than one that ran on the song"},
    {"autofilter", "LFO stereo mode", filter, {u(88, 1)}, {u(88, 0)}},

    {"lofi", "Pre filter", lofi, {u(36, 1)}, {u(36, 0)}},
    {"lofi", "Post filter", lofi, {u(40, 1)}, {u(40, 0)}},
    {"lofi", "DC", lofi + Fields{u(20, 1)}, {u(44, 1)}, {u(44, 0)}},
    {"lofi", "Sub-sample clock", lofi, {u(48, 1)}, {u(48, 0)}},
    {"lofi", "Quantization", lofi, {u(20, 1)}, {u(20, 0)}},
    {"lofi", "Dither", lofi, {u(24, 2)}, {u(24, 0)}},
    {"lofi", "Rate back to the host's", lofi + Fields{u(36, 1), u(40, 1)}, {f(8, 9000.0F)}, {f(8, 96000.0F)}, nullptr, {},
      "the rate glides, so its clock ticks on other frames"},
  };
  static constexpr std::array<const char *, 8> kEqTypes{"High cut", "Low cut", "Band pass", "Low shelf", "High shelf", "Bell", "Notch", "All pass"};
  for (uint32_t type = 0; type < kEqTypes.size(); ++type) rows.push_back({"eq", kEqTypes[type], eq_plain + eq_ring(1, type, 100.0F), {u(eq_band(1), 1)}, {u(eq_band(1), 0)}});
  const size_t band_type = eq_band(1) + 4;
  rows.push_back({"eq", "Type Low cut 48 to 12", eq_plain + eq_ring(1, 9, 100.0F), {u(band_type, 9)}, {u(band_type, 1)}});
  rows.push_back({"eq", "Type High cut 48 to 12", eq_plain + eq_ring(1, 8, 100.0F), {u(band_type, 8)}, {u(band_type, 0)}});
  rows.push_back({"eq", "Type Bell to Low shelf", eq_plain + eq_ring(1, 5, 100.0F), {u(band_type, 5)}, {u(band_type, 3)}});
  rows.push_back({"eq", "Type Bell to Notch", eq_plain + eq_ring(1, 5, 100.0F), {u(band_type, 5)}, {u(band_type, 6)}});
  static constexpr std::array<const char *, 6> kSpectralModes{"Mode Freeze", "Mode Gate", "Mode Morph", "Mode Shift/Blur", "Mode HPSS", "Mode Noise"};
  const Fields modes = spectral + Fields{f(20, -40.0F), f(36, 12.0F), f(40, 0.5F), f(44, 0.7F), f(48, 0.8F)};
  for (uint32_t mode = 0; mode < 6; ++mode) rows.push_back({"spectral", kSpectralModes[mode], modes, {u(12, mode)}, {u(12, mode == 2 ? 4U : 2U)}});
  rows.push_back({"spectral", "Mode Noise, learned", modes, {u(12, 5)}, {u(12, 2)}, nullptr, {u(12, 5), f(52, 1.0F)}});
  rows.push_back({"spectral", "Mode Freeze, frozen", modes + Fields{f(16, 1.0F)}, {u(12, 0)}, {u(12, 2)}, "Freeze holds the spectrum"});
  static constexpr std::array<const char *, 4> kFilterModes{"Type Low-pass to High-pass", "Type Low-pass to Band-pass", "Type Low-pass to Notch", "Type Low-pass to Peak"};
  for (uint32_t mode = 1; mode <= 4; ++mode) rows.push_back({"autofilter", kFilterModes[mode - 1], filter, {u(4, 0)}, {u(4, mode)}});
  for (const HarnessEffectState &effect : kHarnessEffectStates) rows.push_back({effect.name, "Device on/off", {}, {u(0, 1)}, {u(0, 0)}});
  return rows;
}

std::vector<uint8_t> bytes_at(const std::vector<uint8_t> &state, size_t offset) {
  return {state.begin() + static_cast<std::ptrdiff_t>(offset), state.begin() + static_cast<std::ptrdiff_t>(offset + 4)};
}

uint32_t u32_at(const std::vector<uint8_t> &state, size_t offset) {
  uint32_t value = 0;
  std::memcpy(&value, bytes_at(state, offset).data(), sizeof(value));
  return value;
}

float f32_at(const std::vector<uint8_t> &state, size_t offset) {
  float value = 0.0F;
  std::memcpy(&value, bytes_at(state, offset).data(), sizeof(value));
  return value;
}

uint32_t latency_of(const HarnessEffectState &effect, const std::vector<uint8_t> &state) {
  switch (effect.kind) {
    case DAW_AUDIO_PROCESSOR_KIND_SATURATOR: return daw::audio_core::SaturatorKernel::latency_frames(u32_at(state, 4) != 0, u32_at(state, 16));
    case DAW_AUDIO_PROCESSOR_KIND_EQ: return u32_at(state, 12) != 0 ? DAW_AUDIO_CORE_EQ_HIGH_QUALITY_LATENCY_FRAMES : 0U;
    case DAW_AUDIO_PROCESSOR_KIND_FLANGER: return daw::audio_core::ChorusKernel::latency_frames(
      u32_at(state, 28) != 0 ? daw::audio_core::ChorusMode::ThroughZero : daw::audio_core::ChorusMode::Flanger, kRate);
    case DAW_AUDIO_PROCESSOR_KIND_GATE: return daw::audio_core::GateKernel::latency_frames(f32_at(state, 36), kRate);
    case DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR: return daw::audio_core::CompressorKernel::latency_frames(f32_at(state, 40), kRate);
    case DAW_AUDIO_PROCESSOR_KIND_LIMITER: return daw::audio_core::LimiterKernel::latency_frames(f32_at(state, 12), kRate);
    case DAW_AUDIO_PROCESSOR_KIND_SPECTRAL: return u32_at(state, 4);
    case DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER: return daw::audio_core::AutoFilterKernel::latency_frames(u32_at(state, 8) != 0);
    default: return 0;
  }
}

// Noise over a low tone, different on each side, so filters at both ends and a side signal all have something to hold.
Planar sound(uint32_t blocks, uint32_t seed) {
  const size_t frames = static_cast<size_t>(blocks) * kBlock;
  Planar out{noise(seed, 0.2, frames), noise(seed + 100, 0.2, frames)};
  const std::vector<float> low = sine(100.0, kRate, 0.3, frames + 160);
  for (size_t n = 0; n < frames; ++n) {
    out.left[n] += low[n];
    out.right[n] += 0.6F * low[n + 160];
  }
  return out;
}

struct Device {
  const HarnessEffectState &effect;
  Rig rig;
  Planar out{std::vector<float>(kBlock), std::vector<float>(kBlock)};
  std::vector<float> quiet = std::vector<float>(kBlock);

  Device(const HarnessEffectState &which, const std::vector<uint8_t> &state)
      : effect(which), rig(which, kRate, {}, state, false, latency_of(which, state)) {
    const daw_audio_transport_state running{.epoch = 1, .running = 1, .frame = 0, .tempo_bpm = 120.0};
    if (daw_audio_core_set_transport(rig.core(), &running) != DAW_AUDIO_CORE_OK) std::abort();
  }

  void set(const std::vector<uint8_t> &state) { rig.edit(state, latency_of(effect, state)); }

  void run(const Planar *input, size_t block) {
    const float *left = input == nullptr ? quiet.data() : input->left.data() + block * kBlock;
    const float *right = input == nullptr ? quiet.data() : input->right.data() + block * kBlock;
    rig.process(left, right, kBlock, {}, out.left.data(), out.right.data());
  }

  void play(const Planar &input) { for (size_t block = 0; block < input.left.size() / kBlock; ++block) run(&input, block); }
  void silence(double seconds) { for (uint32_t block = 0; block < static_cast<uint32_t>(seconds * kRate / kBlock); ++block) run(nullptr, 0); }
};

double difference(const Device &a, const Device &b) {
  return std::max(max_difference(a.out.left, b.out.left, 0, kBlock), max_difference(a.out.right, b.out.right, 0, kBlock));
}

struct Level {
  double silence = 0.0;  // left over while nothing is played
  double sound = 0.0;    // and in the next sound
};

constexpr double kDies = 2.0;

// The next sound starts after a silence, or with the switch when `at_once`.
Level leftovers(const HarnessEffectState &effect, const std::vector<uint8_t> &first, const std::vector<uint8_t> &on,
  const std::vector<uint8_t> &off, uint32_t blocks, uint32_t seed, bool at_once, double amount) {
  Planar before = sound(blocks, seed);
  const Planar after = sound(48, seed + 7);
  Planar early = sound(48, seed + 14);
  for (Planar *each : {&before, &early}) {
    for (std::vector<float> *channel : {&each->left, &each->right}) for (float &sample : *channel) sample *= static_cast<float>(amount);
  }
  Device device(effect, first);
  Device twin(effect, first);
  for (Device *each : {&device, &twin}) {
    each->play(early);
    each->set(on);
    each->play(before);
  }
  device.set(off);
  device.silence(kDies + 0.5);
  twin.silence(kDies);
  twin.set(off);
  twin.silence(0.5);
  device.set(on);
  twin.set(on);
  Level level;
  for (uint32_t block = 0; block < (at_once ? 0U : 48U); ++block) {
    device.run(nullptr, 0);
    twin.run(nullptr, 0);
    level.silence = std::max(level.silence, difference(device, twin));
  }
  for (uint32_t block = 0; block < 48; ++block) {
    device.run(&after, block);
    twin.run(&after, block);
    level.sound = std::max(level.sound, difference(device, twin));
  }
  return level;
}

// How far a device that was switched to `state` is from one that started there, once both have settled.
double ignored(const HarnessEffectState &effect, const std::vector<uint8_t> &from, const std::vector<uint8_t> &state) {
  Device switched(effect, from);
  Device started(effect, state);
  switched.silence(0.1);
  started.silence(0.1);
  switched.set(state);
  started.set(state);
  switched.silence(1.5);
  started.silence(1.5);
  const Planar after = sound(48, 9);
  double worst = 0.0;
  for (uint32_t block = 0; block < 48; ++block) {
    switched.run(&after, block);
    started.run(&after, block);
    worst = std::max(worst, difference(switched, started));
  }
  return worst;
}

double relative_db(double level) { return to_db(level / kSoundPeak); }

void check(const Switch &row) {
  const HarnessEffectState &effect = effect_named(row.effect);
  const std::vector<uint8_t> one = state_of(row, row.one);
  const std::vector<uint8_t> other = state_of(row, row.other);
  const auto direction = [&](const std::vector<uint8_t> &on, const std::vector<uint8_t> &off, const char *way) {
    const auto levels = [&](double amount) {
      Level most;
      for (const bool at_once : {false, true}) {
        const Level level = leftovers(effect, row.first.empty() ? on : state_of(row, row.first), on, off, at_once ? 67 : 60, at_once ? 2 : 1, at_once, amount);
        most.silence = std::max(most.silence, level.silence);
        most.sound = std::max(most.sound, level.sound);
      }
      return most;
    };
    const Level worst = levels(1.0);
    // What the twins part by when nothing was played before: another stretch of a noise, or an LFO that took another path.
    const bool parted = relative_db(std::max(worst.silence, worst.sound)) > kLimitDb;
    const Level unheard = parted && row.intended == nullptr ? levels(0.0) : Level{};
    const double changed = relative_db(ignored(effect, off, on));
    std::printf("LEVEL %s | %s | %s | silence %.1f | sound %.1f | unheard %.1f %.1f | switched against started %.1f%s%s%s%s\n", row.effect, row.name, way,
      relative_db(worst.silence), relative_db(worst.sound), relative_db(unheard.silence), relative_db(unheard.sound), changed,
      row.intended == nullptr ? "" : " | intended: ", row.intended == nullptr ? "" : row.intended,
      row.parts == nullptr ? "" : " | parts: ", row.parts == nullptr ? "" : row.parts);
    if (row.intended != nullptr) return;
    const auto judge = [&](double level, double limit, const char *what) {
      char label[200];
      std::snprintf(label, sizeof(label), "%s: %s (%s), %s (dB)", row.effect, row.name, way, what);
      expect(level <= limit, label, level);
    };
    judge(relative_db(worst.silence), std::max(kLimitDb, relative_db(unheard.silence) + 6.0), "old sound while nothing plays");
    judge(relative_db(worst.sound), std::max(kLimitDb, relative_db(unheard.sound) + 6.0), "old sound in the next sound");
    // A new latency also moves the output in time.
    if (row.parts == nullptr && latency_of(effect, on) == latency_of(effect, off)) judge(changed, kSameDb, "switched on, against started with it");
  };
  direction(one, other, "away and back");
  direction(other, one, "in and out");
}

}  // namespace

int main(int argc, char **argv) {
  bool found = false;
  for (const Switch &row : switches()) {
    if (argc > 1 && std::strcmp(row.effect, argv[1]) != 0) continue;
    found = true;
    check(row);
  }
  if (!found) return 2;
  return failures == 0 ? 0 : 1;
}
