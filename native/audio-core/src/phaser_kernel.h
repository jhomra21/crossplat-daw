#pragma once

// Phaser kernel: a chain of first-order all-pass stages per channel, the LFO moving their frequencies.
//
// The feedback loop has no delay in it. A chain of stages is linear in its input, y = G u + P, where G (the product of
// the stage coefficients) and P (what the stage memories contribute) are known before the sample is: the loop
// u = x + fb y then solves in closed form. The feedback term goes through a soft limiter that is transparent below
// -12 dBFS and ends at -6 dBFS, so a high feedback setting bends the peaks instead of running away.
// Stage coefficients come from the LFO once per kControlFrames and ramp linearly between those points.
// Spread fans the stage frequencies apart (in octaves across the chain); Blend moves the LFO's reach from the centre
// frequency to the spread.
#include "dsp/lfo.h"
#include "dsp/numeric_safety.h"
#include "dsp/parameter_smoother.h"
#include "dsp/stereo.h"
#include "dsp/wet_finish.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace daw::audio_core {

struct PhaserValues {
  float center_hz = 1000.0F;
  float depth_octaves = 3.0F;
  float rate_hz = 0.3F;
  float feedback = 0.3F;
  float stereo_phase = 0.5F;
  float mix = 0.5F;
  float spread_octaves = 0.0F;
  float blend = 0.0F;
  float safe_bass_hz = 20.0F;
  float output_db = 0.0F;
};

struct PhaserConfig {
  uint32_t stages = 6;    // 4, 6, 8 or 12
  uint32_t waveform = 0;  // dsp::lfoShape
  bool safe_bass = false;
};

class PhaserKernel {
 public:
  static constexpr uint32_t kMaximumStages = 12;
  static constexpr uint32_t kControlFrames = 8;
  static constexpr float kLimiterKnee = 0.25F;
  static constexpr float kLimiterCeiling = 0.5F;

  void prepare(double sampleRate) {
    sampleRate_ = sampleRate;
    center_.prepare(sampleRate, kSmoothMs);
    for (auto *smoother : {&depth_, &feedback_, &stereo_, &mix_, &spread_, &blend_}) smoother->prepare(sampleRate, kSmoothMs);
    finish_.prepare(sampleRate);
    initialized_ = false;
    reset();
  }

  void reset() {
    stages_ = {};
    finish_.reset();
    clock_ = {};
    frame_ = 0;
    applied_stages_ = 0;
  }

  static float soft_limit(float x) {
    const float magnitude = std::fabs(x);
    if (magnitude <= kLimiterKnee) return x;
    const float room = kLimiterCeiling - kLimiterKnee;
    return std::copysign(kLimiterKnee + room * std::tanh((magnitude - kLimiterKnee) / room), x);
  }

  // One frame: its settings, then its sound.
  void process(const PhaserValues &values, const PhaserConfig &config, float bypass, float inLeft, float inRight,
    float &outLeft, float &outRight) {
    control(values, config);
    render(bypass, inLeft, inRight, outLeft, outRight);
  }

  // Takes the settings of the next frame and moves the smoothers on by it.
  void control(const PhaserValues &values, const PhaserConfig &config) {
    if (!initialized_) initialize(values);
    center_.setTarget(values.center_hz);
    depth_.setTarget(values.depth_octaves);
    feedback_.setTarget(values.feedback);
    stereo_.setTarget(values.stereo_phase);
    mix_.setTarget(values.mix);
    spread_.setTarget(values.spread_octaves);
    blend_.setTarget(values.blend);
    now_ = {.center_hz = center_.next(), .depth_octaves = depth_.next(), .rate_hz = values.rate_hz, .feedback = feedback_.next(),
      .stereo_phase = stereo_.next(), .mix = mix_.next(), .spread_octaves = spread_.next(), .blend = blend_.next()};
    config_ = config;
    finish_.next(values.safe_bass_hz, 1.0F, values.output_db);
  }

  // Whether another control with the same settings would change nothing.
  bool still() const {
    if (center_.settling()) return false;
    for (const auto *smoother : {&depth_, &feedback_, &stereo_, &mix_, &spread_, &blend_}) if (smoother->settling()) return false;
    return finish_.still();
  }

  // One frame with the settings control() took. The LFO and the coefficients that follow it go on here.
  void render(float bypass, float inLeft, float inRight, float &outLeft, float &outRight) {
    if ((frame_++ & (kControlFrames - 1U)) == 0U) retarget(config_);

    const float input[2] = {std::isfinite(inLeft) ? inLeft : 0.0F, std::isfinite(inRight) ? inRight : 0.0F};
    const dsp::StereoFloat chained = run_chain(dsp::StereoFloat{input[0], input[1]});
    float wet[2] = {chained[0], chained[1]};
    clock_.advance(static_cast<double>(now_.rate_hz) / sampleRate_);
    finish_.apply(config_.safe_bass, wet[0], wet[1]);
    const float gain = finish_.gain();
    float out[2];
    for (uint32_t c = 0; c < 2; ++c) {
      const float mixed = (input[c] * (1.0F - now_.mix) + wet[c] * now_.mix) * gain;
      out[c] = mixed + (input[c] - mixed) * bypass;
    }
    if (!std::isfinite(out[0]) || !std::isfinite(out[1])) {
      reset();
      out[0] = out[1] = 0.0F;
    }
    outLeft = out[0];
    outRight = out[1];
  }

  // `frames` of silence at rest: only the LFO goes on, and with it the coefficients. No ramp is left out, because each starts from
  // the rounding of the one before it.
  void rest(const PhaserValues &values, const PhaserConfig &config, uint32_t frames) {
    const double cycles = static_cast<double>(values.rate_hz) / sampleRate_;
    for (uint32_t frame = 0; frame < frames; ++frame) {
      if ((frame_++ & (kControlFrames - 1U)) == 0U) retarget(config);
      for (uint32_t k = 0; k < config.stages; ++k) stages_[k].coefficient += stages_[k].step;
      clock_.advance(cycles);
    }
  }

  bool at_rest(const PhaserConfig &config) const {
    if (!still()) return false;
    for (uint32_t k = 0; k < config.stages; ++k) if (!dsp::isSilent(stages_[k].x1) || !dsp::isSilent(stages_[k].y1)) return false;
    return finish_.at_rest(config.safe_bass);
  }

 private:
  static constexpr double kSmoothMs = 12.0;

  struct Stage {
    dsp::StereoFloat coefficient = dsp::StereoFloat(0.0F);
    dsp::StereoFloat step = dsp::StereoFloat(0.0F);
    dsp::StereoFloat x1 = dsp::StereoFloat(0.0F);
    dsp::StereoFloat y1 = dsp::StereoFloat(0.0F);
  };

  void initialize(const PhaserValues &values) {
    center_.reset(values.center_hz);
    depth_.reset(values.depth_octaves);
    feedback_.reset(values.feedback);
    stereo_.reset(values.stereo_phase);
    mix_.reset(values.mix);
    spread_.reset(values.spread_octaves);
    blend_.reset(values.blend);
    initialized_ = true;
  }

  float stage_coefficient(float octaves) const {
    const float frequency = std::clamp(now_.center_hz * std::exp2(octaves), 20.0F, 0.49F * static_cast<float>(sampleRate_));
    const float tangent = std::tan(3.14159265358979323846F * frequency / static_cast<float>(sampleRate_));
    return (tangent - 1.0F) / (tangent + 1.0F);
  }

  void retarget(const PhaserConfig &config) {
    const bool snap = applied_stages_ != config.stages;
    const bool uniform = now_.spread_octaves == 0.0F && now_.blend == 0.0F;
    for (uint32_t c = 0; c < 2; ++c) {
      const float lfo = clock_.shape(config.waveform, c == 1 ? static_cast<double>(now_.stereo_phase) : 0.0);
      const float sweep = now_.depth_octaves * lfo;
      float shared = 0.0F;
      if (uniform) shared = stage_coefficient(sweep);
      for (uint32_t k = 0; k < config.stages; ++k) {
        float next = shared;
        if (!uniform) {
          const float position = config.stages > 1 ? static_cast<float>(k) / static_cast<float>(config.stages - 1) - 0.5F : 0.0F;
          next = stage_coefficient(sweep * (1.0F - now_.blend) + (now_.spread_octaves + now_.blend * sweep) * position);
        }
        if (snap) stages_[k].coefficient[c] = next;
        stages_[k].step[c] = (next - stages_[k].coefficient[c]) / static_cast<float>(kControlFrames);
      }
    }
    // A stage that went off lets go of its last samples, which it would otherwise play when it comes back on.
    if (snap) for (uint32_t k = config.stages; k < kMaximumStages; ++k) stages_[k].x1 = stages_[k].y1 = dsp::StereoFloat(0.0F);
    applied_stages_ = config.stages;
  }

  dsp::StereoFloat run_chain(dsp::StereoFloat x) {
    const uint32_t stages = config_.stages;
    const dsp::StereoFloat feedback = dsp::StereoFloat(now_.feedback);
    dsp::StereoFloat gain = dsp::StereoFloat(1.0F);
    dsp::StereoFloat past = dsp::StereoFloat(0.0F);
    std::array<dsp::StereoFloat, kMaximumStages> memory;
    for (uint32_t k = 0; k < stages; ++k) {
      Stage &stage = stages_[k];
      stage.coefficient += stage.step;
      const dsp::StereoFloat c = stage.coefficient;
      memory[k] = stage.x1 - c * stage.y1;
      gain *= c;
      past = c * past + memory[k];
    }
    dsp::StereoFloat value = (x + feedback * past) / (dsp::StereoFloat(1.0F) - feedback * gain);
    const dsp::StereoFloat fed = feedback * (gain * value + past);
    for (uint32_t c = 0; c < 2; ++c) if (std::fabs(fed[c]) > kLimiterKnee) value[c] = x[c] + soft_limit(fed[c]);
    for (uint32_t k = 0; k < stages; ++k) {
      Stage &stage = stages_[k];
      const dsp::StereoFloat out = stage.coefficient * value + memory[k];
      stage.x1 = dsp::flushDenormal(value);
      stage.y1 = dsp::flushDenormal(out);
      value = out;
    }
    return value;
  }

  double sampleRate_ = 48000.0;
  bool initialized_ = false;
  std::array<Stage, kMaximumStages> stages_{};
  dsp::ParameterSmoother<dsp::SmoothDomain::Log> center_;
  dsp::ParameterSmoother<> depth_, feedback_, stereo_, mix_, spread_, blend_;
  dsp::WetFinish finish_;
  dsp::LfoClock clock_;
  PhaserValues now_;  // where the smoothers stand at this frame
  PhaserConfig config_;
  uint32_t frame_ = 0;
  uint32_t applied_stages_ = 0;
};

}  // namespace daw::audio_core
