#pragma once

// Tremolo and Auto Pan kernel, independent of the audio-core graph so it can be measured on its own.
//
// One LFO per channel. Phase offsets both channels (where a synced LFO starts in the bar); Stereo Phase offsets the
// right channel only. The LFO's unipolar value is bent by Shape (an exponent, 1 at Shape 0.5) and then drives
//   Tremolo:  gain = (1 - depth + depth * shaped) / max(1 - depth + depth * mean, 0.5), where mean is the shape's average
//             over one cycle, so the average gain is 1 whatever Depth is, except that the normaliser never drops below
//             0.5: a skewed Shape (mean under 0.5) at high Depth would otherwise push peaks past +6 dB, so the gain is
//             capped at 2 and the average falls below 1 there. At the default Shape (mean 0.5) the cap never engages;
//   Auto Pan: each channel's gain is the equal-power curve (sine of a quarter-cycle angle) of its own LFO, as in Live's two
//             LFOs driving the left and right amplitudes. At Stereo Phase 0.5 (180 degrees, Auto Pan's default) the LFOs are
//             opposite, so the pair holds constant power and sits at -3 dB in the centre; at 0 both channels move together.
// Square and random shapes are slewed for a couple of milliseconds so their steps do not click.
// With Sync on and the transport running, the LFO phase comes from the song position.
#include "dsp/lfo.h"
#include "dsp/numeric_safety.h"
#include "dsp/parameter_smoother.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace daw::audio_core {

enum class AmplitudeKind : uint32_t { Tremolo = 0, AutoPan = 1 };

struct AmplitudeValues {
  float rate_hz = 4.0F;
  float depth = 0.5F;
  float shape = 0.5F;
  float phase = 0.0F;         // cycles, both channels
  float stereo_phase = 0.0F;  // cycles, right channel only
};

struct AmplitudeConfig {
  AmplitudeKind kind = AmplitudeKind::Tremolo;
  uint32_t waveform = 0;  // dsp::lfoShape
  uint32_t division = 5;  // index into the tempo-sync table
  bool sync = false;
  bool invert = false;
};

class AmplitudeModulationKernel {
 public:
  static constexpr uint32_t kControlFrames = 8;
  static constexpr uint32_t kSquare = 4;
  static constexpr uint32_t kSampleAndHold = 5;

  void prepare(double sampleRate) {
    sampleRate_ = sampleRate;
    for (auto *smoother : {&depth_, &shape_, &phase_, &stereo_}) smoother->prepare(sampleRate, kSmoothMs);
    slew_coefficient_ = static_cast<float>(1.0 - std::exp(-1000.0 / (kSlewMs * sampleRate)));
    initialized_ = false;
    reset();
  }

  void reset() {
    clock_ = {};
    slew_ = {};
    frame_ = 0;
  }

  // Average of the shaped unipolar LFO over a cycle, for an exponent > 0. The sine's is the Beta-function integral
  // of cos^(2 exponent); the stepped square only visits 0 and 1; the other shapes are uniform on [0, 1].
  static float mean_shaped(uint32_t waveform, float exponent) {
    if (waveform == 0) return std::exp(std::lgamma(exponent + 0.5F) - std::lgamma(exponent + 1.0F)) * 0.56418958354775628695F;
    if (waveform == kSquare) return 0.5F;
    return 1.0F / (exponent + 1.0F);
  }

  // One frame: its settings, then its sound.
  void process(const AmplitudeValues &values, const AmplitudeConfig &config, const dsp::LfoTransport &transport,
    float bypass, float inLeft, float inRight, float &outLeft, float &outRight) {
    control(values, config, transport);
    render(bypass, inLeft, inRight, outLeft, outRight);
  }

  // Takes the settings of the next frame, and where the song is then, and moves the smoothers on by it.
  void control(const AmplitudeValues &values, const AmplitudeConfig &config, const dsp::LfoTransport &transport) {
    if (!initialized_) initialize(values);
    depth_.setTarget(values.depth);
    shape_.setTarget(values.shape);
    phase_.setTarget(values.phase);
    stereo_.setTarget(values.stereo_phase);
    now_ = {.rate_hz = values.rate_hz, .depth = depth_.next(), .shape = shape_.next(), .phase = phase_.next(), .stereo_phase = stereo_.next()};
    config_ = config;
    transport_ = transport;
    rate_hz_ = rate_hz(values, config, transport.tempo_bpm);
  }

  // Whether another control with the same settings would change nothing.
  bool still() const { return !depth_.settling() && !shape_.settling() && !phase_.settling() && !stereo_.settling(); }

  // One frame with the settings control() took. The song, the LFO and the steps in which the bend follows Shape go on here.
  void render(float bypass, float inLeft, float inRight, float &outLeft, float &outRight) {
    if ((frame_++ & (kControlFrames - 1U)) == 0U && (now_.shape != bent_shape_ || config_.waveform != bent_waveform_)) {
      bent_shape_ = now_.shape;
      bent_waveform_ = config_.waveform;
      exponent_ = std::exp2(4.0F * (bent_shape_ - 0.5F));
      mean_ = mean_shaped(bent_waveform_, exponent_);
    }

    const float depth = now_.depth;
    const bool locked = config_.sync && transport_.running;
    const double cycles = locked ? static_cast<double>(transport_.frame) / sampleRate_ * rate_hz_ : 0.0;
    ++transport_.frame;
    const float input[2] = {std::isfinite(inLeft) ? inLeft : 0.0F, std::isfinite(inRight) ? inRight : 0.0F};
    float shaped[2];
    for (uint32_t c = 0; c < 2; ++c) {
      const double offset = static_cast<double>(now_.phase) + (c == 1 ? static_cast<double>(now_.stereo_phase) : 0.0);
      const float bent = bend(config_, locked ? dsp::lfoAtPhase(config_.waveform, cycles + offset, 0) : clock_.shape(config_.waveform, offset));
      slew_[c] = stepped(config_) ? slewed(c, bent) : bent;
      shaped[c] = slew_[c];
    }
    clock_.advance(rate_hz_ / sampleRate_);

    float gain[2];
    if (config_.kind == AmplitudeKind::Tremolo) {
      const float average = std::max(1.0F - depth + depth * mean_, 0.5F);
      for (uint32_t c = 0; c < 2; ++c) gain[c] = (1.0F - depth + depth * shaped[c]) / average;
    } else {
      // Each channel's angle runs 0 (silent) to 0.25 (full) in cycles; opposite LFOs make the two angles sum to 0.25.
      const float angleLeft = (depth * (2.0F * shaped[0] - 1.0F) + 1.0F) * 0.125F;
      const float angleRight = (depth * (2.0F * shaped[1] - 1.0F) + 1.0F) * 0.125F;
      gain[0] = dsp::fastSineCycles(angleLeft);
      gain[1] = dsp::fastSineCycles(angleRight);
    }
    float out[2];
    for (uint32_t c = 0; c < 2; ++c) {
      const float processed = input[c] * gain[c];
      out[c] = processed + (input[c] - processed) * bypass;
    }
    if (!std::isfinite(out[0]) || !std::isfinite(out[1])) {
      reset();
      out[0] = out[1] = 0.0F;
    }
    outLeft = out[0];
    outRight = out[1];
  }

  // `frames` of silence at rest and with the transport stopped: only the LFO goes on, and the slew that follows its steps.
  void rest(const AmplitudeValues &values, const AmplitudeConfig &config, double tempo_bpm, uint32_t frames) {
    const double cycles = rate_hz(values, config, tempo_bpm) / sampleRate_;
    frame_ += frames;
    const double phase = static_cast<double>(phase_.target());
    const double offset[2] = {phase, phase + static_cast<double>(stereo_.target())};
    if (!stepped(config)) {
      // A smooth LFO is not slewed, but a stepped one that takes over with the next sound starts from its last value.
      clock_.advance(cycles, frames - 1U);
      for (uint32_t c = 0; c < 2; ++c) slew_[c] = bend(config, clock_.shape(config.waveform, offset[c]));
      return clock_.advance(cycles);
    }
    float lfo[2] = {clock_.shape(config.waveform, offset[0]), clock_.shape(config.waveform, offset[1])};
    float bent[2] = {bend(config, lfo[0]), bend(config, lfo[1])};
    for (uint32_t frame = 0; frame < frames; ++frame) {
      for (uint32_t c = 0; c < 2; ++c) {
        const float next = clock_.shape(config.waveform, offset[c]);
        if (next != lfo[c]) bent[c] = bend(config, next);
        lfo[c] = next;
        slew_[c] = slewed(c, bent[c]);
      }
      clock_.advance(cycles);
    }
  }

  // Only a gain is applied, so there is no signal to hold.
  bool at_rest() const { return still(); }

 private:
  static constexpr double kSmoothMs = 12.0;
  static constexpr double kSlewMs = 2.0;

  static bool stepped(const AmplitudeConfig &config) { return config.waveform == kSquare || config.waveform == kSampleAndHold; }

  static double rate_hz(const AmplitudeValues &values, const AmplitudeConfig &config, double tempo_bpm) {
    return config.sync ? dsp::lfoSyncRateHz(config.division, tempo_bpm) : values.rate_hz;
  }

  // The LFO as a unipolar value bent by Shape.
  float bend(const AmplitudeConfig &config, float lfo) const {
    const float unipolar = std::clamp(0.5F + 0.5F * (config.invert ? -lfo : lfo), 0.0F, 1.0F);
    return exponent_ == 1.0F ? unipolar : std::pow(unipolar, exponent_);
  }

  float slewed(uint32_t channel, float bent) const { return slew_[channel] + slew_coefficient_ * (bent - slew_[channel]); }

  void initialize(const AmplitudeValues &values) {
    depth_.reset(values.depth);
    shape_.reset(values.shape);
    phase_.reset(values.phase);
    stereo_.reset(values.stereo_phase);
    initialized_ = true;
  }

  double sampleRate_ = 48000.0;
  bool initialized_ = false;
  dsp::ParameterSmoother<> depth_, shape_, phase_, stereo_;
  AmplitudeValues now_;  // where the smoothers stand at this frame
  AmplitudeConfig config_;
  dsp::LfoTransport transport_;
  double rate_hz_ = 0.0;
  dsp::LfoClock clock_;
  std::array<float, 2> slew_{};
  float slew_coefficient_ = 1.0F;
  float exponent_ = 1.0F;
  float mean_ = 0.5F;
  float bent_shape_ = -1.0F;  // the Shape and the waveform the exponent and the mean stand for
  uint32_t bent_waveform_ = 0;
  uint32_t frame_ = 0;
};

}  // namespace daw::audio_core
