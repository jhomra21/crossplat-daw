// Rest: while the transport is stopped, a processor whose input is silent and whose memory has died away skips its blocks.
// One ctest per group (argv[1]). The ways it could go wrong, and the group that holds each:
//   effects     a tail is cut short, a first note or monitored input is lost or late (it starts inside a block), an envelope or an
//               LFO jumps on waking, an effect that sounds on silence goes quiet, or an effect never rests at all
//   continuous  a rested effect answers differently from one that ran all along
//   lfo         a free-running LFO stands still during the rest, or does not take the rate, the waveform, the tempo or the graph that
//               arrives meanwhile; a slewed step, a ramp between control points or a rare control point is lost with an odd block size
//   waking      something a running effect keeps up every frame is old after the rest, and the setting that changes with the sound
//               that wakes it reads it: the slew of a stepped LFO, or where a control step stands within a pause of odd blocks
//   hidden      an effect whose output is silent but whose loop still rings (Dry/Wet at 0) rests and loses, or freezes, the loop;
//               a frozen loop stops; what a part of an effect held when it was switched off comes back after the rest
//   changes     a parameter event, a state patch, a tempo change or a bypass that arrives while resting is missed or applied late
//   arrivals    a control that has arrived still moves, or never counts as arrived: a delay filter that drifts on while the delay runs
//               and stands while it rests, a move too small for Fade, an Auto Filter linked in a held attack, a tail that ends below
//               the float floor
//   transport   an effect rests while the transport runs, or stays asleep when it starts
//   meters      the device tap of a resting gate stops showing the gain it takes off
//   sidechain   a compressor keyed by another track rests on its own silent input
#include "../src/audio_core_internal.h"
#include "dsp_harness_rig.h"

#include <cstdio>
#include <cstring>
#include <tuple>

namespace {

using namespace harness;

constexpr uint32_t kRate = 48000;
constexpr uint32_t kBlock = 128;

bool resting(daw_audio_core_handle handle) {
  const Core &core = *to_core(handle);
  return core.processor_rest[core.published_graph->processors[0].history_slot].resting;
}

void keep_awake(daw_audio_core_handle handle) {
  Core &core = *to_core(handle);
  core.processor_rest[core.published_graph->processors[0].history_slot] = {};
}

struct Out {
  std::array<float, kBlock> left{};
  std::array<float, kBlock> right{};
};

float peak(const Out &out) {
  float most = 0.0F;
  for (uint32_t n = 0; n < kBlock; ++n) most = std::max({most, std::fabs(out.left[n]), std::fabs(out.right[n])});
  return most;
}

// One effect that may rest beside one that is kept awake.
struct Pair {
  Rig rests;
  Rig awake;
  double worst = 0.0;
  float last_peak = 0.0F;

  Pair(const HarnessEffectState &effect, std::vector<uint32_t> targets = {}, std::vector<uint8_t> state = {})
      : rests(effect, kRate, targets, state), awake(effect, kRate, targets, state) {}

  void step(const std::vector<float> &input, const std::vector<daw_audio_processor_event> &events = {}) { step(input, input, events); }

  void step(const std::vector<float> &left, const std::vector<float> &right, const std::vector<daw_audio_processor_event> &events) {
    const uint32_t frames = static_cast<uint32_t>(left.size());
    Out a, b;
    rests.process(left.data(), right.data(), frames, events, a.left.data(), a.right.data());
    keep_awake(awake.core());
    awake.process(left.data(), right.data(), frames, events, b.left.data(), b.right.data());
    for (uint32_t n = 0; n < kBlock; ++n) {
      worst = std::max({worst, std::fabs(static_cast<double>(a.left[n]) - b.left[n]), std::fabs(static_cast<double>(a.right[n]) - b.right[n])});
    }
    last_peak = peak(a);
  }

  void silence(double seconds, uint32_t frames = kBlock) {
    const std::vector<float> quiet(frames);
    for (uint32_t block = 0; block < static_cast<uint32_t>(seconds * kRate / frames); ++block) step(quiet);
  }

  // Silent seconds until the effect rests, or -1 when it has not within `limit`.
  double until_rest(double limit) {
    const std::vector<float> quiet(kBlock);
    for (uint32_t block = 0; block < static_cast<uint32_t>(limit * kRate / kBlock); ++block) {
      if (resting(rests.core())) return static_cast<double>(block) * kBlock / kRate;
      step(quiet);
    }
    return -1.0;
  }

  // Noise whose first sample falls inside a block.
  void burst(uint32_t seed, double seconds = 0.5) {
    std::vector<float> input = noise(seed, 0.25, static_cast<uint32_t>(seconds * kRate / kBlock) * kBlock);
    std::fill_n(input.begin(), 77, 0.0F);
    for (size_t at = 0; at < input.size(); at += kBlock) {
      step(std::vector<float>(input.begin() + static_cast<std::ptrdiff_t>(at), input.begin() + static_cast<std::ptrdiff_t>(at + kBlock)));
    }
  }
};

void report(bool ok, const char *effect, const char *what, double value) {
  char label[160];
  std::snprintf(label, sizeof(label), "%s: %s", effect, what);
  expect(ok, label, value);
}

bool sounds_on_silence(const HarnessEffectState &effect) {
  return effect.kind == DAW_AUDIO_PROCESSOR_KIND_SPECTRAL || effect.kind == DAW_AUDIO_PROCESSOR_KIND_LOFI;
}

void effects() {
  for (const HarnessEffectState &effect : kHarnessEffectStates) {
    Pair pair(effect);
    pair.burst(1);
    const double rested = pair.until_rest(sounds_on_silence(effect) ? 5.0 : 60.0);
    if (sounds_on_silence(effect)) {
      report(rested < 0.0, effect.name, "never rests (seconds until it did)", rested);
      continue;
    }
    report(rested >= 0.0, effect.name, "rests once its tail is over (seconds)", rested);
    report(pair.worst <= 1.0e-9, effect.name, "the tail before the rest, against no rest (max abs)", pair.worst);
    pair.silence(1.0);
    report(pair.worst <= 1.0e-9, effect.name, "a resting effect is silent (max abs)", pair.worst);
    pair.burst(2);
    report(pair.last_peak > 1.0e-3F, effect.name, "sounds again after the rest (peak)", pair.last_peak);
    pair.silence(0.5);
    report(pair.worst <= 1.0e-9, effect.name, "the signal after the rest, against no rest (max abs)", pair.worst);
  }
}

void continuous() {
  for (const char *name : {"utility", "saturator", "eq", "gate", "compressor", "limiter", "delay"}) {
    Pair pair(effect_named(name));
    pair.burst(3);
    const double rested = pair.until_rest(60.0);
    pair.silence(3.0);
    pair.burst(4);
    pair.silence(0.5);
    report(rested >= 0.0 && pair.worst <= 1.0e-7, name, "against an effect that ran through the pause (max abs)", pair.worst);
  }
}

template <class State>
std::vector<uint8_t> edited(const HarnessEffectState &effect, void (*edit)(State &)) {
  State state;
  std::memcpy(&state, effect.bytes.data(), sizeof(state));
  edit(state);
  std::vector<uint8_t> bytes(sizeof(state));
  std::memcpy(bytes.data(), &state, sizeof(state));
  return bytes;
}

daw_audio_processor_event event_of(uint32_t target, float value) {
  return {.processor_instance_id = 1, .parameter_target = target, .frame_offset = 31, .value = value};
}

// The pause of one free-running LFO, and everything that can reach it meanwhile. Bit for bit: a resting LFO takes the same steps.
void free_running(const char *name, const char *setting, uint32_t rate_target, const std::vector<uint8_t> &state, const std::vector<uint8_t> &edit) {
  const HarnessEffectState &effect = effect_named(name);
  Pair pair(effect, {rate_target}, state);
  char label[160];
  const auto same = [&](const char *what) {
    pair.burst(21, 0.1);
    std::snprintf(label, sizeof(label), "%s, %s", setting, what);
    report(pair.worst == 0.0, name, label, pair.worst);
    pair.worst = 0.0;
  };
  const auto rest = [&](double seconds, uint32_t frames = kBlock) {
    const double rested = pair.until_rest(60.0);
    if (rested < 0.0) report(false, name, "rests", rested);
    pair.silence(seconds, frames);
  };
  pair.burst(20, 0.1);
  rest(0.37);
  same("after a short pause");
  rest(5.3);
  same("after a long pause");
  rest(0.7, 77);
  same("after a pause in odd blocks");
  rest(0.3);
  pair.step(std::vector<float>(kBlock), {event_of(rate_target, 2.7F)});
  same("a rate event during the pause");
  rest(0.3);
  same("the rate of that event holds in the next pause");
  rest(0.3);
  const daw_audio_transport_state slower{.epoch = 1, .running = 0, .frame = 0, .tempo_bpm = 83.0};
  for (const Rig *rig : {&pair.rests, &pair.awake}) if (daw_audio_core_set_transport(rig->core(), &slower) != DAW_AUDIO_CORE_OK) std::abort();
  rest(0.3);
  same("a tempo change during the pause");
  rest(0.3);
  pair.rests.patch(edit);
  pair.awake.patch(edit);
  rest(0.3);
  same("a state patch during the pause");
  rest(0.3);
  for (const bool bypassed : {true, false}) {
    pair.rests.set_bypassed(bypassed);
    pair.awake.set_bypassed(bypassed);
    rest(0.3);
  }
  same("new graphs during the pause");
  rest(0.3);
  const daw_audio_transport_state running{.epoch = 1, .running = 1, .frame = 0, .tempo_bpm = 83.0};
  for (const Rig *rig : {&pair.rests, &pair.awake}) if (daw_audio_core_set_transport(rig->core(), &running) != DAW_AUDIO_CORE_OK) std::abort();
  same("play after the pause");
}

void lfo() {
  struct Row {
    const char *effect;
    const char *setting;
    uint32_t rate_target;
    Fields state;
    Fields edit;
  };
  const Fields fast_voices{f(36, 0.5F)};
  const Fields shaped{f(12, 0.9F), f(16, 0.8F), f(8, 19.0F)};
  // Short tails, so the rests come soon.
  const Fields swept{f(48, 2.0F), f(36, 5.0F)};
  const Fields moving{f(4, 1.0F), f(8, 0.2F), f(16, 0.7F), f(24, 20.0F), f(28, 0.7F), f(92, 2.0F), f(96, 0.9F)};
  const std::vector<Row> rows{
    {"chorus", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_CHORUS_RATE_HZ, {}, {f(12, 1.9F)}},
    {"chorus", "sample and hold", DAW_AUDIO_PROCESSOR_PARAMETER_CHORUS_RATE_HZ, {u(32, 5), f(12, 9.0F)}, {u(32, 6)}},
    {"chorus", "Vintage", DAW_AUDIO_PROCESSOR_PARAMETER_CHORUS_RATE_HZ, {u(28, 2)}, {f(4, 7.0F)}},
    {"flanger", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_FLANGER_RATE_HZ, {}, {f(12, 1.9F)}},
    {"flanger", "wander", DAW_AUDIO_PROCESSOR_PARAMETER_FLANGER_RATE_HZ, {u(32, 6), f(12, 9.0F)}, {u(32, 4)}},
    {"phaser", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_PHASER_RATE_HZ, {}, {f(16, 1.9F)}},
    {"phaser", "12 stages, Spread and Blend", DAW_AUDIO_PROCESSOR_PARAMETER_PHASER_RATE_HZ, {u(4, 12), f(40, 1.5F), f(44, 0.4F), f(16, 9.0F)}, {u(4, 4)}},
    {"phaser", "sample and hold", DAW_AUDIO_PROCESSOR_PARAMETER_PHASER_RATE_HZ, {u(32, 5), f(16, 19.0F)}, {u(32, 6)}},
    {"ensemble", "slow and fast", DAW_AUDIO_PROCESSOR_PARAMETER_ENSEMBLE_RATE_HZ, fast_voices, {f(40, 4.3F)}},
    {"ensemble", "wander", DAW_AUDIO_PROCESSOR_PARAMETER_ENSEMBLE_RATE_HZ, fast_voices + Fields{u(28, 6)}, {u(28, 5)}},
    {"tremolo", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_TREMOLO_RATE_HZ, {f(12, 0.9F)}, {f(8, 1.9F)}},
    {"tremolo", "square with Shape", DAW_AUDIO_PROCESSOR_PARAMETER_TREMOLO_RATE_HZ, shaped + Fields{u(4, 4)}, {f(16, 0.3F)}},
    {"tremolo", "sample and hold with Shape, inverted", DAW_AUDIO_PROCESSOR_PARAMETER_TREMOLO_RATE_HZ, shaped + Fields{u(4, 5), u(32, 1)}, {u(4, 6)}},
    {"tremolo", "synced", DAW_AUDIO_PROCESSOR_PARAMETER_TREMOLO_RATE_HZ, {f(12, 0.9F), u(24, 1), u(28, 5)}, {u(28, 9)}},
    {"autopan", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_AUTOPAN_RATE_HZ, {f(12, 0.9F)}, {f(8, 1.9F)}},
    {"autopan", "square, synced", DAW_AUDIO_PROCESSOR_PARAMETER_AUTOPAN_RATE_HZ, shaped + Fields{u(4, 4), u(24, 1), u(28, 13)}, {u(24, 0)}},
    {"autofilter", "sine", DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_RATE_HZ, swept, {f(44, 1.9F)}},
    {"autofilter", "sample and hold, detuned right", DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_RATE_HZ, swept + Fields{u(40, 5), u(88, 1), f(56, 0.3F), f(44, 7.0F)}, {u(40, 1)}},
    {"autofilter", "synced", DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_RATE_HZ, swept + Fields{u(80, 1)}, {u(84, 9)}},
    {"reverb", "tail Chorus and Spin", DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_CHORUS_RATE_HZ, moving + Fields{u(20, 1), u(88, 1)}, {f(28, 1.3F)}},
    {"reverb", "Chorus and Spin off, then on", DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTION_MOD_RATE_HZ, moving + Fields{u(20, 0), u(88, 0)}, {u(20, 1), u(88, 1)}},
  };
  for (const Row &row : rows) {
    const std::vector<uint8_t> state = with_fields(effect_named(row.effect).bytes, row.state);
    free_running(row.effect, row.setting, row.rate_target, state, with_fields(state, row.edit));
  }
}

void waking() {
  struct Row {
    const char *effect;
    const char *change;
    Fields state;
    Fields edit;
  };
  const Fields deep{f(8, 1.3F), f(12, 1.0F)};
  std::vector<Row> rows;
  for (const char *name : {"tremolo", "autopan"}) {
    for (const uint32_t waveform : {0U, 1U, 6U}) {
      for (const uint32_t stepped : {4U, 5U}) rows.push_back({name, "a smooth waveform to a stepped one", deep + Fields{u(4, waveform)}, {u(4, stepped)}});
    }
    rows.push_back({name, "a synced sine with Shape to an inverted square", deep + Fields{f(16, 0.8F), u(24, 1)}, {u(4, 4), u(32, 1)}});
    rows.push_back({name, "Sync on", deep, {u(24, 1)}});
    rows.push_back({name, "Depth, Shape and Phase", deep, {f(12, 0.4F), f(16, 0.2F), f(20, 0.3F)}});
  }
  rows.insert(rows.end(), {
    {"utility", "Gain, Width and Bass Mono", {}, {f(4, -9.0F), f(24, 0.3F), u(52, 1)}},
    {"saturator", "Drive and Curve", {}, {f(20, 9.0F), u(8, 1)}},
    {"eq", "a band's frequency and gain", {u(24, 1)}, {f(32, 700.0F), f(36, 9.0F)}},
    {"chorus", "Vintage, Delay and Waveform", {}, {u(28, 2), f(4, 7.0F), u(32, 5)}},
    {"flanger", "Delay, Feedback and Waveform", {}, {f(4, 1.3F), f(16, 0.4F), u(32, 5)}},
    {"phaser", "Stages, Frequency and Waveform", {}, {u(4, 12), f(8, 500.0F), u(32, 5)}},
    {"ensemble", "Delay, Fast Depth and Waveform", {}, {f(8, 13.0F), f(36, 1.0F), u(28, 5)}},
    {"gate", "Detector and Threshold", {}, {u(40, 1), f(8, -30.0F)}},
    {"compressor", "Threshold, Peak and Auto Release", {}, {f(4, -35.0F), u(20, 0)}},
    {"limiter", "Gain, Ceiling and Auto Release", {}, {f(24, 9.0F), f(4, -3.0F), u(20, 1)}},
    {"delay", "Dry/Wet, Feedback, Filter and Time", {u(24, 0), f(48, 30.0F)}, {f(68, 0.7F), f(64, 0.6F), u(16, 1), f(48, 20.0F)}},
    {"reverb", "Spin, Chorus, Reflect and Decay", {f(8, 0.2F)}, {u(20, 1), u(88, 1), f(16, 0.8F), f(8, 0.4F)}},
    {"autofilter", "type, LFO and Clip", {f(36, 5.0F)}, {u(4, 1), f(48, 2.0F), u(40, 5), u(68, 1)}},
  });
  for (const Row &row : rows) {
    const HarnessEffectState &effect = effect_named(row.effect);
    const std::vector<uint8_t> state = with_fields(effect.bytes, row.state);
    for (const uint32_t frames : {kBlock, 77U}) {
      Pair pair(effect, {}, state);
      pair.burst(30, 0.1);
      const double rested = pair.until_rest(60.0);
      pair.silence(0.37, frames);
      for (Rig *rig : {&pair.rests, &pair.awake}) rig->patch(with_fields(state, row.edit));
      const std::vector<float> left = noise(31, 0.25, 40 * kBlock), right = noise(32, 0.25, 40 * kBlock);
      for (std::ptrdiff_t at = 0; at < std::ptrdiff_t{40} * kBlock; at += kBlock) {
        pair.step({left.begin() + at, left.begin() + at + kBlock}, {right.begin() + at, right.begin() + at + kBlock}, {});
      }
      char label[160];
      std::snprintf(label, sizeof(label), "%s, in the block that wakes it after blocks of %u (max abs)", row.change, frames);
      report(rested >= 0.0 && pair.worst <= 1.0e-7, row.effect, label, pair.worst);
    }
  }
}

void hidden() {
  const HarnessEffectState &delay = effect_named("delay");
  Pair dry(delay, {DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_DRY_WET}, edited<daw_audio_delay_state>(delay, [](daw_audio_delay_state &state) {
    state.feedback = 0.95F;
    state.filter_enabled = 0;
    state.dry_wet = 0.0F;
  }));
  dry.burst(5);
  const double early = dry.until_rest(4.0);
  report(early < 0.0 && dry.last_peak == 0.0F, "delay", "Dry/Wet 0 over a ringing loop does not rest (seconds until it did)", early);
  dry.step(std::vector<float>(kBlock), {event_of(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_DRY_WET, 1.0F)});
  dry.silence(0.5);
  report(dry.last_peak > 1.0e-3F && dry.worst <= 1.0e-9, "delay", "the loop is still there when Dry/Wet comes up (max abs)", dry.worst);

  Pair frozen_delay(delay, {}, edited<daw_audio_delay_state>(delay, [](daw_audio_delay_state &state) {
    state.filter_enabled = 0;
    state.feedback = 1.0F;
  }));
  frozen_delay.burst(6);
  const double delay_rest = frozen_delay.until_rest(20.0);
  report(delay_rest < 0.0 && frozen_delay.last_peak > 1.0e-3F, "delay", "a loop at unity feedback goes on (peak)", frozen_delay.last_peak);

  // The tail must hold sound before it is frozen, so Freeze arrives as a patch.
  const HarnessEffectState &reverb = effect_named("reverb");
  Pair frozen(reverb);
  frozen.burst(7);
  const std::vector<uint8_t> state = edited<daw_audio_reverb_state>(reverb, [](daw_audio_reverb_state &value) { value.freeze = 1; });
  frozen.rests.patch(state);
  frozen.awake.patch(state);
  const double reverb_rest = frozen.until_rest(20.0);
  report(reverb_rest < 0.0 && frozen.last_peak > 1.0e-4F, "reverb", "a frozen tail goes on (peak)", frozen.last_peak);

  Pair reflected(reverb, {DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTIONS});
  reflected.burst(17);
  reflected.step(noise(18, 0.25, kBlock), {event_of(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTIONS, 0.0F)});
  reflected.burst(19);
  const double emptied = reflected.until_rest(60.0);
  reflected.step(std::vector<float>(kBlock), {event_of(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTIONS, 1.0F)});
  float returned = 0.0F;
  for (uint32_t block = 0; block < kRate / kBlock; ++block) {
    reflected.step(std::vector<float>(kBlock));
    returned = std::max(returned, reflected.last_peak);
  }
  report(emptied >= 0.0 && returned == 0.0F, "reverb", "Reflect up after a rest at Reflect 0 brings nothing back (peak)", returned);
}

void changes() {
  const HarnessEffectState &delay = effect_named("delay");
  const auto rested_pair = [&](Pair &pair, const char *what) {
    pair.burst(8);
    report(pair.until_rest(60.0) >= 0.0, "delay", what, 1.0);
  };
  const auto answers = [&](Pair &pair, const char *what) {
    report(!resting(pair.rests.core()), "delay", what, 0.0);
    // A delay time glides for a while (Repitch), so one that was missed or came late bends the pitch of what follows.
    pair.silence(2.0);
    pair.burst(9);
    pair.silence(1.0);
    report(pair.worst <= 1.0e-9, "delay", "and it answers as one that never rested (max abs)", pair.worst);
  };
  {
    Pair pair(delay, {DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_DRY_WET, DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FEEDBACK});
    rested_pair(pair, "rests before the parameter event");
    pair.step(std::vector<float>(kBlock), {event_of(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FEEDBACK, 0.1F)});
    answers(pair, "a parameter event wakes it in its block");
    pair.until_rest(60.0);
    pair.silence(0.5);
    pair.burst(10);
    report(pair.worst <= 1.0e-9, "delay", "the value holds over the next rest (max abs)", pair.worst);
  }
  {
    Pair pair(delay);
    rested_pair(pair, "rests before the state patch");
    const std::vector<uint8_t> state = edited<daw_audio_delay_state>(delay, [](daw_audio_delay_state &value) {
      value.division_left = 3;
      value.feedback = 0.3F;
    });
    pair.rests.patch(state);
    pair.awake.patch(state);
    pair.silence(static_cast<double>(kBlock) / kRate);
    answers(pair, "a state patch wakes it");
  }
  {
    Pair pair(delay);
    rested_pair(pair, "rests before the tempo change");
    const daw_audio_transport_state transport{.epoch = 1, .running = 0, .frame = 0, .tempo_bpm = 90.0};
    for (const Rig *rig : {&pair.rests, &pair.awake}) {
      if (daw_audio_core_set_transport(rig->core(), &transport) != DAW_AUDIO_CORE_OK) std::abort();
    }
    pair.silence(static_cast<double>(kBlock) / kRate);
    answers(pair, "a tempo change wakes it");
  }
  {
    Pair pair(delay);
    rested_pair(pair, "rests before the bypass");
    pair.rests.set_bypassed(true);
    pair.awake.set_bypassed(true);
    pair.silence(static_cast<double>(kBlock) / kRate);
    answers(pair, "a bypass wakes it");
  }
}

void arrivals() {
  const HarnessEffectState &delay = effect_named("delay");
  const std::vector<uint8_t> filtered = edited<daw_audio_delay_state>(delay, [](daw_audio_delay_state &state) { state.filter_enabled = 1; });
  for (const auto &[what, target, value] : {std::tuple{"frequency", DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FILTER_HZ, 3000.0F},
         std::tuple{"width", DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FILTER_WIDTH, 1.0F}}) {
    Pair pair(delay, {static_cast<uint32_t>(target)}, filtered);
    pair.burst(12);
    pair.step(std::vector<float>(kBlock), {event_of(target, value)});
    pair.burst(13);
    const double rested = pair.until_rest(60.0);
    pair.silence(60.0);
    pair.burst(14);
    pair.silence(0.5);
    char label[120];
    std::snprintf(label, sizeof(label), "after its filter %s moved, against one that ran through the pause (max abs)", what);
    report(rested >= 0.0 && pair.worst <= 1.0e-7, "delay", label, pair.worst);
  }

  Pair faded(delay, {DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_TIME_LEFT_MS}, edited<daw_audio_delay_state>(delay, [](daw_audio_delay_state &state) {
    state.smoothing = 1;
    state.sync_left = 0;
    state.time_left_ms = 250.0F;
  }));
  faded.burst(15);
  faded.step(std::vector<float>(kBlock), {event_of(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_TIME_LEFT_MS, 250.0001F)});
  const double settled = faded.until_rest(60.0);
  report(settled >= 0.0, "delay", "rests after a move too small for Fade (seconds)", settled);

  const HarnessEffectState &autofilter = effect_named("autofilter");
  const auto held = [&](uint32_t link) {
    daw_audio_autofilter_state state;
    std::memcpy(&state, autofilter.bytes.data(), sizeof(state));
    state.envelope_hold = 1;
    state.envelope_attack_ms = 500.0F;
    state.envelope_link = link;
    std::vector<uint8_t> bytes(sizeof(state));
    std::memcpy(bytes.data(), &state, sizeof(state));
    return bytes;
  };
  Pair linked(autofilter, {}, held(0));
  linked.step(noise(16, 0.25, kBlock));
  linked.rests.patch(held(1));
  linked.awake.patch(held(1));
  const double follower = linked.until_rest(60.0);
  report(follower >= 0.0, "autofilter", "rests after Link came on in a held attack (seconds)", follower);

  Pair faint(autofilter, {}, held(0));
  faint.step(std::vector<float>(kBlock, 1.0e-20F));
  const double ended = faint.until_rest(60.0);
  report(ended >= 0.0, "autofilter", "rests after a tail that ended below the float floor (seconds)", ended);
}

void transport() {
  const HarnessEffectState &eq = effect_named("eq");
  Rig rig(eq, kRate);
  const std::vector<float> quiet(kBlock);
  Out out;
  const auto run = [&](uint32_t blocks) {
    for (uint32_t block = 0; block < blocks; ++block) rig.process(quiet.data(), quiet.data(), kBlock, {}, out.left.data(), out.right.data());
  };
  run(kRate / kBlock);
  report(resting(rig.core()), "eq", "rests while the transport is stopped", 1.0);
  const daw_audio_transport_state running{.epoch = 1, .running = 1, .frame = 0, .tempo_bpm = 120.0};
  if (daw_audio_core_set_transport(rig.core(), &running) != DAW_AUDIO_CORE_OK) std::abort();
  run(1);
  report(!resting(rig.core()), "eq", "the first running block wakes it", 0.0);
  run(5 * kRate / kBlock);
  report(!resting(rig.core()), "eq", "never rests while the transport runs", 0.0);
}

void meters() {
  const HarnessEffectState &gate = effect_named("gate");
  Pair pair(gate);
  if (daw_audio_core_set_device_tap_node(pair.rests.core(), 2) != DAW_AUDIO_CORE_OK) std::abort();
  pair.burst(11);
  const double rested = pair.until_rest(60.0);
  report(rested >= 0.0, "gate", "rests with the device tap on it (seconds)", rested);
  const float before = daw_audio_core_device_tap(pair.rests.core())->stages[0].gain_reduction_db;
  pair.step(std::vector<float>(kBlock));
  const daw_audio_device_tap_block &tap = *daw_audio_core_device_tap(pair.rests.core());
  report(tap.stage_count == 1 && tap.stages[0].instance_id == 1, "gate", "a resting stage is still reported", tap.stage_count);
  report(before > 1.0F && tap.stages[0].gain_reduction_db == before, "gate", "with the gain it takes off (dB)", tap.stages[0].gain_reduction_db);
  report(tap.stages[0].output_peak[0] == 0.0F, "gate", "and no level", tap.stages[0].output_peak[0]);
}

// Track 1 keys the compressor on track 2, whose own input is silent.
void sidechain() {
  const HarnessEffectState &effect = effect_named("compressor");
  daw_audio_core_handle core = 0;
  const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = kBlock, .max_channels = 2,
    .max_assets = 1, .sample_rate_hz = kRate};
  if (daw_audio_core_create(&config, &core) != DAW_AUDIO_CORE_OK) std::abort();
  const auto node = [](uint64_t id, uint32_t kind, uint32_t bus) {
    return daw_audio_graph_node_descriptor{.id = id, .kind = kind, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = bus};
  };
  const std::array<daw_audio_graph_node_descriptor, 3> nodes{{node(1, DAW_AUDIO_GRAPH_NODE_SOURCE, 0),
    node(2, DAW_AUDIO_GRAPH_NODE_SOURCE, DAW_AUDIO_GRAPH_INPUT_BUS_DISCONNECTED), node(3, DAW_AUDIO_GRAPH_NODE_MASTER, 0)}};
  const std::array<daw_audio_graph_edge_descriptor, 3> edges{{
    {.id = 1, .from_node_id = 1, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER},
    {.id = 2, .from_node_id = 1, .to_node_id = 2, .target_processor_id = 1, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER, .sidechain = 1},
    {.id = 3, .from_node_id = 2, .to_node_id = 3, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER},
  }};
  const daw_audio_processor_descriptor processor{.node_id = 2, .instance_id = 1, .kind = effect.kind, .state_version = effect.schema_version,
    .state_size = static_cast<uint32_t>(effect.bytes.size()), .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
    .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .state = effect.bytes.data()};
  const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = 1, .node_count = 3,
    .edge_count = 3, .processor_count = 1, .nodes = nodes.data(), .edges = edges.data(), .processors = &processor};
  const auto prepared = daw_audio_core_prepare_graph(core, &request);
  if (prepared != DAW_AUDIO_CORE_OK || daw_audio_core_publish(core, 1) != DAW_AUDIO_CORE_OK) std::abort();
  std::vector<float> key(kBlock);
  Out out;
  const float *inputs[]{key.data(), key.data()};
  float *outputs[]{out.left.data(), out.right.data()};
  const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = kBlock, .channel_count = 2,
    .input_bus_count = 1, .inputs = inputs, .outputs = outputs, .graph_revision = 1};
  // The key is silent long enough to rest, then sounds.
  for (const float level : {0.0F, 0.5F}) {
    std::fill(key.begin(), key.end(), level);
    for (uint32_t index = 0; index < 2 * kRate / kBlock; ++index) {
      if (daw_audio_core_process(core, &block) != DAW_AUDIO_CORE_OK) std::abort();
    }
  }
  report(!resting(core), "compressor", "keyed by a sounding track it does not rest", 0.0);
  const float reduction = -to_core(core)->compressor_histories[to_core(core)->published_graph->processors[0].compressor_slot].kernel.gain_reduction_db();
  report(reduction > 3.0F, "compressor", "and its gain follows the key (dB)", reduction);
  daw_audio_core_destroy(core);
}

}  // namespace

int main(int argc, char **argv) {
  const char *group = argc > 1 ? argv[1] : "";
  if (std::strcmp(group, "effects") == 0) effects();
  else if (std::strcmp(group, "continuous") == 0) continuous();
  else if (std::strcmp(group, "lfo") == 0) lfo();
  else if (std::strcmp(group, "waking") == 0) waking();
  else if (std::strcmp(group, "hidden") == 0) hidden();
  else if (std::strcmp(group, "changes") == 0) changes();
  else if (std::strcmp(group, "arrivals") == 0) arrivals();
  else if (std::strcmp(group, "transport") == 0) transport();
  else if (std::strcmp(group, "meters") == 0) meters();
  else if (std::strcmp(group, "sidechain") == 0) sidechain();
  else return 2;
  return failures == 0 ? 0 : 1;
}
