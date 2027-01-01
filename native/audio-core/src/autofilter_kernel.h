#pragma once

// Auto Filter DSP kernel, independent of the audio-core graph so it can be measured on its own.
//
// Signal path per channel: drive (tanh, antialiased at 2x in Hi-Quality) -> state-variable filter (12 or 24 dB, with a
// runaway guard on the integrator states) -> output gain -> optional soft clip -> dry/wet mix. Hi-Quality runs the
// drive, filter and clip at twice the rate between a half-band pair and delays the dry path by that pair's latency.
// Left and right go through the filter side by side. The half-band pairs run one channel at a time: native compilers round their
// sums by where the history wraps, which no side by side version repeats.
#include "dsp/adaa.h"
#include "dsp/half_band_oversampler.h"
#include "dsp/lfo.h"
#include "dsp/numeric_safety.h"
#include "dsp/parameter_smoother.h"
#include "dsp/stereo.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace daw::audio_core {

struct AutoFilterConfig {
  uint32_t mode = 0;          // 0 low-pass, 1 high-pass, 2 band-pass, 3 notch, 4 peak
  uint32_t slope = 0;         // 0 = 12 dB/oct, 1 = 24 dB/oct
  uint32_t waveform = 0;      // 0 sine, 1 triangle, 2 saw down, 3 saw up, 4 square, 5 sample and hold
  uint32_t stereo_mode = 0;   // 0 = the stereo value offsets the right LFO's phase, 1 = it detunes the right LFO's rate
  uint32_t division = 5;      // index into the tempo-sync table
  bool hi_quality = false;
  bool clip = false;
  bool env_hold = false;      // the envelope finishes its attack before it releases
  bool env_link = false;      // both channels follow the louder of the two
  bool sync = false;          // LFO rate follows the tempo
};

struct AutoFilterValues {
  float frequency_hz = 1000.0F;
  float resonance = 0.0F;
  float drive_db = 0.0F;
  float mix = 1.0F;
  float output_db = 0.0F;
  float env_amount_octaves = 0.0F;
  float env_attack_ms = 10.0F;
  float env_release_ms = 100.0F;
  float lfo_rate_hz = 1.0F;
  float lfo_depth_octaves = 0.0F;
  float lfo_phase_offset = 0.0F;
  float lfo_stereo_phase = 0.0F;
};

class AutoFilterKernel {
 public:
  static constexpr float kMinimumQ = 0.70710678F;
  static constexpr float kMaximumQ = 8.0F;
  static constexpr uint32_t kHistoryFrames = 64;  // power of two above the oversampler latency

  void prepare(double sampleRate) {
    sampleRate_ = sampleRate;
    each_smoother(*this, values_, [sampleRate](auto &smoother, float) { smoother.prepare(sampleRate, 8.0); });
    initialized_ = false;
    reset();
  }

  void reset() {
    channels_ = {};
    paths_ = {};
    dry_ = {};
    fading_ = false;
  }

  // One frame: its settings, then its sound.
  void process(const AutoFilterValues &values, const AutoFilterConfig &config, const dsp::LfoTransport &transport, float bypass,
    float inLeft, float inRight, float &outLeft, float &outRight) {
    control(values, config, transport.tempo_bpm);
    render(transport, bypass, inLeft, inRight, outLeft, outRight);
  }

  // Takes the settings of the next frame and moves the smoothers on by it. Discrete settings may change at any frame; filter
  // type and slope crossfade, quality resets the oversampler.
  void control(const AutoFilterValues &values, const AutoFilterConfig &config, double tempo_bpm) {
    const bool first = !initialized_;
    if (first) initialize(values, config);
    apply_config(config);
    smooth(values);
    if (first || values.env_attack_ms != values_.env_attack_ms) attack_ = follower_coefficient(values.env_attack_ms, 0.5F);
    if (first || values.env_release_ms != values_.env_release_ms) release_ = follower_coefficient(values.env_release_ms, 5.0F);
    lfo_rate_ = lfo_rate_hz(values, config, tempo_bpm);
    values_ = values;
  }

  // Whether another control with the same settings would change nothing.
  bool still() const {
    bool still = true;
    each_smoother(*this, values_, [&still](const auto &smoother, float) { still = still && !smoother.settling(); });
    return still;
  }

  // One frame with the settings control() took. What moves by itself moves here: the envelope, the LFO, the fade between types.
  void render(const dsp::LfoTransport &transport, float bypass, float inLeft, float inRight, float &outLeft, float &outRight) {
    const dsp::StereoFloat input{std::isfinite(inLeft) ? inLeft : 0.0F, std::isfinite(inRight) ? inRight : 0.0F};
    update_envelope(input);
    const bool locked = applied_.sync && transport.running;
    const double cycles = locked ? static_cast<double>(transport.frame) / sampleRate_ * lfo_rate_ : 0.0;
    for (uint32_t c = 0; c < 2; ++c) channels_[c].cutoff = modulated_cutoff(c, locked, cycles);
    design(paths_[active_]);
    if (fading_) design(paths_[1 - active_]);

    dry_[write_ & (kHistoryFrames - 1)] = input;
    const dsp::StereoFloat dry = dry_[(write_ - latency_frames(applied_.hi_quality)) & (kHistoryFrames - 1)];
    ++write_;

    dsp::StereoFloat wet;
    if (applied_.hi_quality) {
      const auto left = channels_[0].oversampler.up(input[0]);
      const auto right = channels_[1].oversampler.up(input[1]);
      const dsp::StereoFloat first = shape(dsp::StereoFloat{left.first, right.first});
      const dsp::StereoFloat second = shape(dsp::StereoFloat{left.second, right.second});
      for (uint32_t c = 0; c < 2; ++c) wet[c] = channels_[c].oversampler.down(first[c], second[c]);
    } else {
      wet = shape(input);
    }
    for (uint32_t c = 0; c < 2; ++c) {
      if (std::isfinite(wet[c])) continue;
      for (Path &path : paths_) for (Stage &stage : path.stages) stage.ic1[c] = stage.ic2[c] = 0.0F;
      channels_[c].oversampler.reset();
      channels_[c].drive_adaa.reset();
      channels_[c].clip_adaa.reset();
      wet[c] = 0.0F;
    }
    if (fading_ && ++fade_position_ >= fade_frames_) fading_ = false;
    const dsp::StereoFloat mixed = dry + (wet - dry) * dsp::StereoFloat(mix_value_);
    const dsp::StereoFloat output = dsp::flushDenormal(mixed + (dry - mixed) * dsp::StereoFloat(bypass));
    outLeft = output[0];
    outRight = output[1];
  }

  // `frames` of silence at rest and with the transport stopped: only the LFOs go on.
  void rest(const AutoFilterValues &values, const AutoFilterConfig &config, double tempo_bpm, uint32_t frames) {
    const double base = lfo_rate_hz(values, config, tempo_bpm);
    for (uint32_t c = 0; c < 2; ++c) {
      channels_[c].clock.advance(base * lfo_detune(c, values, config) / sampleRate_, frames);
      channels_[c].oversampler.skip(frames);
    }
  }

  // A held attack does not count: one whose envelope is still silent is an attack to a peak below the float floor.
  bool at_rest() const {
    const Path &path = paths_[active_];
    for (uint32_t stage = 0; stage <= path.slope; ++stage) {
      if (!dsp::isSilent(path.stages[stage].ic1) || !dsp::isSilent(path.stages[stage].ic2)) return false;
    }
    for (const Channel &channel : channels_) {
      if (!dsp::isSilent(channel.envelope) || (applied_.hi_quality && !channel.oversampler.silent())) return false;
    }
    return still() && !fading_;
  }

  float cutoff_hz(uint32_t channel) const { return channels_[channel].cutoff; }

  static uint32_t latency_frames(bool hiQuality) { return hiQuality ? dsp::HalfBandOversampler2x::latencyFrames() : 0; }

  static float q_from_resonance(float resonance) {
    return kMinimumQ * std::pow(kMaximumQ / kMinimumQ, std::clamp(resonance, 0.0F, 1.0F));
  }

 private:
  static double lfo_rate_hz(const AutoFilterValues &values, const AutoFilterConfig &config, double tempo_bpm) {
    return config.sync ? dsp::lfoSyncRateHz(config.division, tempo_bpm) : values.lfo_rate_hz;
  }
  static double lfo_detune(uint32_t channel, const AutoFilterValues &values, const AutoFilterConfig &config) {
    return channel == 1 && config.stereo_mode == 1 ? 1.0 + values.lfo_stereo_phase : 1.0;
  }

  // Every smoother with the value it follows. One that is missing here follows nothing.
  template <class Kernel, class Visit>
  static void each_smoother(Kernel &kernel, const AutoFilterValues &values, Visit visit) {
    visit(kernel.frequency_, values.frequency_hz);
    visit(kernel.resonance_, values.resonance);
    visit(kernel.drive_, values.drive_db);
    visit(kernel.mix_, values.mix);
    visit(kernel.output_, values.output_db);
  }

  struct Stage {
    dsp::StereoFloat ic1 = dsp::StereoFloat(0.0F);
    dsp::StereoFloat ic2 = dsp::StereoFloat(0.0F);
  };
  struct Coefficients {
    dsp::StereoFloat a1;
    dsp::StereoFloat a2;
    dsp::StereoFloat a3;
    dsp::StereoFloat k;
  };
  // A filter of one type and slope, with the cutoffs and Q its coefficients stand for.
  struct Path {
    std::array<Stage, 2> stages{};
    uint32_t mode = 0;
    uint32_t slope = 0;
    Coefficients coefficients{};
    std::array<float, 2> cutoff{-1.0F, -1.0F};
    float q = -1.0F;
  };
  struct Channel {
    dsp::HalfBandOversampler2x oversampler;
    dsp::Adaa1<dsp::TanhShaper> drive_adaa;
    dsp::Adaa1<dsp::TanhShaper> clip_adaa;
    dsp::LfoClock clock;
    float cutoff = 1000.0F;
    float envelope = 0.0F;
    bool attacking = false;
    float held_peak = 0.0F;
  };

  void initialize(const AutoFilterValues &values, const AutoFilterConfig &config) {
    each_smoother(*this, values, [](auto &smoother, float value) { smoother.reset(value); });
    paths_[0].mode = config.mode;
    paths_[0].slope = config.slope;
    applied_ = config;
    initialized_ = true;
  }

  void apply_config(const AutoFilterConfig &config) {
    if (config.hi_quality != applied_.hi_quality) {
      dry_ = {};
      for (Path &path : paths_) path.q = -1.0F;  // the filter now runs at the other rate
      for (Channel &channel : channels_) {
        channel.oversampler.reset();
        channel.drive_adaa.reset();
      }
    }
    if (config.hi_quality != applied_.hi_quality || config.clip != applied_.clip) {
      for (Channel &channel : channels_) channel.clip_adaa.reset();
    }
    if (config.mode != applied_.mode || config.slope != applied_.slope) {
      // The new type starts from silent state and fades in over 10 ms while the old one fades out.
      active_ = 1 - active_;
      paths_[active_] = Path{};
      paths_[active_].mode = config.mode;
      paths_[active_].slope = config.slope;
      fading_ = true;
      fade_position_ = 0;
      fade_frames_ = std::max<uint32_t>(1, static_cast<uint32_t>(0.010 * sampleRate_));
    }
    applied_ = config;
  }

  void smooth(const AutoFilterValues &values) {
    each_smoother(*this, values, [](auto &smoother, float value) { smoother.setTarget(value); });
    base_frequency_ = frequency_.next();
    const float resonance = resonance_.next();
    if (resonance != last_resonance_) {
      q_ = q_from_resonance(resonance);
      last_resonance_ = resonance;
    }
    const float drive = drive_.next();
    if (drive != last_drive_) {
      drive_gain_ = std::pow(10.0F, drive / 20.0F);
      drive_blend_ = std::min(1.0F, drive / 6.0F);
      last_drive_ = drive;
    }
    if (drive_blend_ <= 0.0F) for (Channel &channel : channels_) channel.drive_adaa.reset();
    mix_value_ = mix_.next();
    const float output = output_.next();
    if (output != last_output_) {
      output_gain_ = std::pow(10.0F, output / 20.0F);
      last_output_ = output;
    }
  }

  float follower_coefficient(float ms, float least_ms) const {
    return std::exp(-1.0F / (std::fmax(least_ms, ms) * 0.001F * static_cast<float>(sampleRate_)));
  }

  // The follower runs on the linear peak; its level maps to the modulation through dB so the amount means the same
  // octaves at any input level: -60 dBFS gives none, 0 dBFS gives the full amount.
  void update_envelope(dsp::StereoFloat input) {
    const float linked = std::fmax(std::fabs(input[0]), std::fabs(input[1]));
    for (uint32_t c = 0; c < (applied_.env_link ? 1U : 2U); ++c) {
      Channel &channel = channels_[c];
      const float level = applied_.env_link ? linked : std::fabs(input[c]);
      float &env = channel.envelope;
      if (applied_.env_hold) {
        if (!channel.attacking && level > env) {
          channel.attacking = true;
          channel.held_peak = level;
        }
        if (channel.attacking) {
          channel.held_peak = std::fmax(channel.held_peak, level);
          env = attack_ * env + (1.0F - attack_) * channel.held_peak;
          if (env >= 0.95F * channel.held_peak) channel.attacking = false;
        } else {
          env = release_ * env + (1.0F - release_) * level;
        }
      } else {
        channel.attacking = false;
        env = level > env ? attack_ * env + (1.0F - attack_) * level : release_ * env + (1.0F - release_) * level;
      }
      env = dsp::flushDenormal(env);
    }
    if (applied_.env_link) {
      channels_[1].envelope = channels_[0].envelope;
      channels_[1].attacking = channels_[0].attacking;
      channels_[1].held_peak = channels_[0].held_peak;
    }
  }

  // `locked` takes the LFO position from the song (`cycles` since song start) instead of the channel's own counter.
  float modulated_cutoff(uint32_t index, bool locked, double cycles) {
    dsp::LfoClock &clock = channels_[index].clock;
    const double detune = lfo_detune(index, values_, applied_);
    float lfo = 0.0F;
    if (values_.lfo_depth_octaves != 0.0F) {
      double phase = values_.lfo_phase_offset;
      if (index == 1 && applied_.stereo_mode == 0) phase += values_.lfo_stereo_phase;
      const double position = locked ? cycles * detune : clock.phase;
      phase += position;
      lfo = dsp::lfoAtPhase(applied_.waveform, phase, locked ? 0U : clock.cycle);
    }
    if (!locked) clock.advance(lfo_rate_ * detune / sampleRate_);
    const float env_unit = values_.env_amount_octaves == 0.0F ? 0.0F
      : std::clamp((20.0F * std::log10(std::fmax(channels_[index].envelope, 1.0e-6F)) + 60.0F) / 60.0F, 0.0F, 1.0F);
    const float octaves = values_.env_amount_octaves * env_unit + values_.lfo_depth_octaves * lfo;
    const float moved = octaves == 0.0F ? base_frequency_ : base_frequency_ * std::exp2(octaves);
    return std::clamp(moved, 20.0F, 0.45F * static_cast<float>(sampleRate_));
  }

  void design(Path &path) {
    if (path.q == q_ && path.cutoff[0] == channels_[0].cutoff && path.cutoff[1] == channels_[1].cutoff) return;
    const float rate = static_cast<float>(applied_.hi_quality ? 2.0 * sampleRate_ : sampleRate_);
    const float k = 1.0F / (path.slope == 0 ? q_ : std::sqrt(q_));
    for (uint32_t c = 0; c < 2; ++c) {
      const float g = std::tan(3.14159265358979323846F * channels_[c].cutoff / rate);
      const float a1 = 1.0F / (1.0F + g * (g + k));
      path.coefficients.a1[c] = a1;
      path.coefficients.a2[c] = g * a1;
      path.coefficients.a3[c] = g * g * a1;
      path.coefficients.k[c] = k;
      path.cutoff[c] = channels_[c].cutoff;
    }
    path.q = q_;
  }

  // The state-variable filter is linear and stable at any fixed cutoff and Q, so with Drive 0 and Clip off it must not
  // colour the signal. This guard only catches a runaway under extreme automation or non-finite input: it sits at 60 dB
  // above full scale, far over the integrator states of a +6 dBFS input at Q 8 (about 30), and bends smoothly above it.
  static constexpr float kStateGuard = 1024.0F;
  static dsp::StereoFloat limit_state(dsp::StereoFloat s) {
    const auto inside = __builtin_elementwise_abs(s) <= dsp::StereoFloat(kStateGuard);
    if ((inside[0] & inside[1]) != 0) return s;
    for (uint32_t c = 0; c < 2; ++c) {
      if (inside[c] != 0) continue;
      const float a = std::fabs(s[c]);
      s[c] = std::copysign(kStateGuard * (1.0F + 2.0F * std::tanh((a / kStateGuard - 1.0F) * 0.5F)), s[c]);
    }
    return s;
  }

  static dsp::StereoFloat stage_output(Stage &stage, const Coefficients &c, uint32_t mode, dsp::StereoFloat x) {
    const dsp::StereoFloat two = dsp::StereoFloat(2.0F);
    const dsp::StereoFloat v3 = x - stage.ic2;
    const dsp::StereoFloat v1 = c.a1 * stage.ic1 + c.a2 * v3;
    const dsp::StereoFloat v2 = stage.ic2 + c.a2 * stage.ic1 + c.a3 * v3;
    stage.ic1 = dsp::flushDenormal(limit_state(two * v1 - stage.ic1));
    stage.ic2 = dsp::flushDenormal(limit_state(two * v2 - stage.ic2));
    const dsp::StereoFloat band = c.k * v1;
    switch (mode) {
      case 1: return x - band - v2;
      case 2: return band;
      case 3: return x - band;
      case 4: return two * v2 + band - x;
      default: return v2;
    }
  }

  static dsp::StereoFloat run_path(Path &path, dsp::StereoFloat x) {
    const dsp::StereoFloat y = stage_output(path.stages[0], path.coefficients, path.mode, x);
    return path.slope == 1 ? stage_output(path.stages[1], path.coefficients, path.mode, y) : y;
  }

  // One sample at the filter's own rate: drive, filter, output gain, clip.
  dsp::StereoFloat shape(dsp::StereoFloat x) {
    if (drive_blend_ > 0.0F) {
      for (uint32_t c = 0; c < 2; ++c) {
        const float u = drive_gain_ * x[c];
        const float shaped = (applied_.hi_quality ? channels_[c].drive_adaa.process(u) : std::tanh(u)) / drive_gain_;
        x[c] = x[c] + drive_blend_ * (shaped - x[c]);
      }
    }
    dsp::StereoFloat y;
    if (fading_) {
      const float weight = static_cast<float>(fade_position_) / static_cast<float>(fade_frames_);
      const dsp::StereoFloat outgoing = run_path(paths_[1 - active_], x);
      const dsp::StereoFloat incoming = run_path(paths_[active_], x);
      y = outgoing + (incoming - outgoing) * dsp::StereoFloat(weight);
    } else {
      y = run_path(paths_[active_], x);
    }
    y *= dsp::StereoFloat(output_gain_);
    if (applied_.clip) {
      for (uint32_t c = 0; c < 2; ++c) y[c] = applied_.hi_quality ? channels_[c].clip_adaa.process(y[c]) : std::tanh(y[c]);
    }
    return y;
  }

  double sampleRate_ = 48000.0;
  bool initialized_ = false;
  AutoFilterConfig applied_{};
  AutoFilterValues values_{};
  std::array<Channel, 2> channels_{};
  std::array<Path, 2> paths_{};
  std::array<dsp::StereoFloat, kHistoryFrames> dry_{};
  uint32_t write_ = 0;
  dsp::ParameterSmoother<dsp::SmoothDomain::Log> frequency_;
  dsp::ParameterSmoother<> resonance_, drive_, mix_, output_;
  float base_frequency_ = 1000.0F;
  float q_ = kMinimumQ;
  float last_resonance_ = -1.0F;
  float drive_gain_ = 1.0F;
  float drive_blend_ = 0.0F;
  float last_drive_ = -1.0F;
  float mix_value_ = 1.0F;
  float output_gain_ = 1.0F;
  float last_output_ = -1000.0F;
  float attack_ = 0.0F;
  float release_ = 0.0F;
  double lfo_rate_ = 0.0;
  uint32_t active_ = 0;
  bool fading_ = false;
  uint32_t fade_position_ = 0;
  uint32_t fade_frames_ = 480;
};

}  // namespace daw::audio_core
