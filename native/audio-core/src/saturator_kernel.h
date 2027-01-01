#pragma once

// Saturator DSP kernel, independent of the audio-core graph so it can be measured on its own.
//
// Signal path per channel: Color pre-EQ (a low and a high shelf) -> Drive -> warp -> Color post-EQ (the inverse shelves)
// -> Post Clip -> Output -> dry/wet. Hi-Quality runs the warp at twice the rate between a minimum-phase polyphase IIR
// half-band pair, with first-order antiderivative antialiasing (ADAA) on every shaped sample; without it the curve is evaluated
// directly. The Color filters run at the base rate; Post Clip has a half-band pair of its own.
//
// With Hi-Quality the wet path trails the input by about three frames per half-band pair (2.6 at low frequencies, rising to
// 14 at 20 kHz at 44.1 kHz), which a partial Dry/Wet would turn into a comb. The device declares latency_frames() and holds the dry
// path back by that many frames. Because a pure delay still parts from the wet path's phase near the band edge, the dry term of a
// mix also runs through a linear twin of the half-band stages (the same up, average, down and droop compensation, without the
// curve), crossfaded in as Dry/Wet leaves 0: at 0 the output is the input delayed by exactly latency_frames().
//
// Every curve has a slope of one at the origin and an asymptote near one, so switching curves does not change the level
// of a quiet signal and Drive 0 passes it through. Arithmetic runs in double; only the smoothers round to float, so the legacy
// worklet reproduces it. Left and right go through the filters side by side; only the curves run one channel at a time.
#include "dsp/biquad.h"
#include "dsp/numeric_safety.h"
#include "dsp/parameter_smoother.h"
#include "dsp/polyphase_iir_half_band.h"
#include "dsp/stereo.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace daw::audio_core {

enum SaturatorCurve : uint32_t { kSoft, kMedium, kHard, kClip, kAnalog, kSine, kBass, kFold, kWarp };

struct SaturatorConfig {
  uint32_t curve = kSoft;
  uint32_t post_clip = 0;  // 0 off, 1 soft, 2 hard
  bool hi_quality = true;
  bool color = false;

  bool operator==(const SaturatorConfig &) const = default;
};

struct SaturatorValues {
  float drive_db = 6.0F;
  float output_db = 0.0F;
  float dry_wet = 1.0F;
  float color_frequency_hz = 1200.0F;
  float color_width = 0.57F;  // 0 narrow .. 1 wide: the shelves' Q falls from 2 to 0.4
  float color_low_db = 0.0F;
  float color_high_db = 0.0F;
  float bass_threshold_db = -12.0F;
  float warp_depth = 0.5F;
  float warp_period = 0.5F;

  bool operator==(const SaturatorValues &) const = default;
};

// The shaped curves, their antiderivatives (zero at the origin) and the knee they share.
struct SaturatorShape {
  static constexpr double kPi = 3.14159265358979323846;
  static constexpr double kLn2 = 0.69314718055994530942;
  static constexpr double kHardSlope = 1.5707963267948966;  // pi / 2: slope one at the origin, asymptote one
  static constexpr double kMediumReach = 1.5;
  static constexpr double kAnalogThreshold = 0.5;
  static constexpr double kMinimumKnee = 1.0e-4;

  double threshold = 0.25;  // Bass Shaper, linear
  double depth = 0.5;
  double period = 0.5;

  static double logcosh(double x) {
    const double a = std::fabs(x);
    return a + std::log1p(std::exp(-2.0 * a)) - kLn2;
  }

  // Linear up to t, then t + h tanh((x - t) / h), h = 1 - t: slope one, asymptote one, no corner.
  static double knee(double a, double t) {
    if (a <= t) return a;
    const double h = std::max(1.0 - t, kMinimumKnee);
    return t + h * std::tanh((a - t) / h);
  }
  static double kneeIntegral(double a, double t) {
    if (a <= t) return 0.5 * a * a;
    const double h = std::max(1.0 - t, kMinimumKnee);
    return 0.5 * t * t + t * (a - t) + h * h * logcosh((a - t) / h);
  }

  double value(uint32_t curve, double u) const {
    switch (curve) {
      case kMedium: {
        const double c = std::clamp(u, -kMediumReach, kMediumReach);
        return c - c * c * c / 6.75;
      }
      case kHard: return std::atan(kHardSlope * u) / kHardSlope;
      case kClip: return std::clamp(u, -1.0, 1.0);
      case kAnalog: return std::copysign(knee(std::fabs(u), kAnalogThreshold), u);
      case kSine: return std::sin(std::clamp(u, -0.5 * kPi, 0.5 * kPi));
      case kBass: return std::copysign(knee(std::fabs(u), threshold), u);
      case kFold: return std::sin(u);
      case kWarp: return (1.0 - depth) * std::tanh(u) + depth * period * std::sin(u / period);
      default: return std::tanh(u);
    }
  }

  double antiderivative(uint32_t curve, double u) const {
    const double a = std::fabs(u);
    switch (curve) {
      case kMedium: return a <= kMediumReach ? 0.5 * u * u - u * u * u * u / 27.0 : a - 0.5625;
      case kHard: return (u * std::atan(kHardSlope * u) - std::log1p(kHardSlope * kHardSlope * u * u) / (2.0 * kHardSlope)) / kHardSlope;
      case kClip: return a <= 1.0 ? 0.5 * u * u : a - 0.5;
      case kAnalog: return kneeIntegral(a, kAnalogThreshold);
      case kSine: return a <= 0.5 * kPi ? 1.0 - std::cos(u) : a - 0.5 * kPi + 1.0;
      case kBass: return kneeIntegral(a, threshold);
      case kFold: return 1.0 - std::cos(u);
      case kWarp: return (1.0 - depth) * logcosh(u) + depth * period * period * (1.0 - std::cos(u / period));
      default: return logcosh(u);
    }
  }
};

// y[n] = (F(x[n]) - F(x[n-1])) / (x[n] - x[n-1]); the curve at the midpoint when the inputs are closer than kMinimumStep.
// F(x[n-1]) is evaluated again when the curve's own parameters moved, so a change does not leak into the quotient.
// The quotient averages the curve over one sample of the doubled rate, a low-pass that costs 0.7 dB at 12 kHz and 2.4 dB at
// 0.45 of the base rate even where the curve is linear; kDroopCompensation, run on the base-rate result, undoes it.
class SaturatorAdaa {
 public:
  static constexpr double kMinimumStep = 1.0e-5;

  void reset() { previous_ = 0.0; previousIntegral_ = 0.0; }

  double process(const SaturatorShape &shape, uint32_t curve, double x, bool shapeMoved) {
    const double integral = shape.antiderivative(curve, x);
    if (shapeMoved) previousIntegral_ = shape.antiderivative(curve, previous_);
    const double step = x - previous_;
    const double y = std::fabs(step) < kMinimumStep ? shape.value(curve, 0.5 * (x + previous_)) : (integral - previousIntegral_) / step;
    previous_ = x;
    previousIntegral_ = integral;
    return y;
  }

 private:
  double previous_ = 0.0;
  double previousIntegral_ = 0.0;
};

// 1 / cos(pi f / (2 fs)) over 0 to 0.45 fs within 0.04 dB, as a biquad (least-squares-free minimax fit, Nelder-Mead on the
// log magnitude, scaled to unity at DC). The ADAA droop depends only on f / fs, so the coefficients hold at every sample rate.
inline constexpr dsp::BiquadCoefficients kDroopCompensation{1.1184109778187417, -0.3453123670227823, -0.1566534332029562, -0.17724601331356163, -0.2063088090934353};

class SaturatorKernel {
 public:
  static constexpr uint32_t kControlFrames = 8;
  static constexpr double kPi = 3.14159265358979323846;
  static constexpr uint32_t kStageLatencyFrames = dsp::PolyphaseIirHalfBand2x::latencyFrames();
  // Dry/Wet at which the twin has fully replaced the pure delay.
  static constexpr double kTwinFullMix = 1.0 / 16.0;

  // The latency the device declares: one half-band pair for the curve, and another for Post Clip.
  static constexpr uint32_t latency_frames(bool hi_quality, uint32_t post_clip) {
    return hi_quality ? kStageLatencyFrames * (post_clip != 0 ? 2U : 1U) : 0U;
  }

  void prepare(double sample_rate) {
    rate_ = sample_rate;
    each_smoother(*this, {}, {}, [this](auto &smoother, float, double ms) { smoother.prepare(rate_, ms); });
    initialized_ = false;
    reset();
  }

  void reset() {
    state_ = State{};
    frame_ = 0;
    designed_ = {};
    shelves_active_ = false;
  }

  // Frames that pass without control(): only the count of control steps goes on, so a later change takes effect in time.
  void skip_controls(uint32_t frames) { frame_ += frames; }

  // The values and config are read once per kControlFrames: the caller builds them only when this is true.
  bool control_due() const { return (frame_ & (kControlFrames - 1U)) == 0U; }

  // One frame: its settings, then its sound.
  void process(const SaturatorValues &values, const SaturatorConfig &config, float input_left, float input_right, float &output_left, float &output_right) {
    control(values, config);
    render(input_left, input_right, output_left, output_right);
  }

  // Takes the settings of the next frame, on the frames where they are due, and moves the smoothers on by it.
  void control(const SaturatorValues &values, const SaturatorConfig &config) {
    const bool tick = control_due();
    if (!initialized_) initialize(values, config);
    if (tick) apply(values, config);
    const float drive_db = drive_.next();
    if (drive_db != last_drive_db_) {
      drive_gain_ = std::pow(10.0, static_cast<double>(drive_db) / 20.0);
      last_drive_db_ = drive_db;
    }
    const float output_db = output_.next();
    if (output_db != last_output_db_) {
      output_gain_ = std::pow(10.0, static_cast<double>(output_db) / 20.0);
      last_output_db_ = output_db;
    }
    wet_mix_ = wet_.next();
    const float threshold_db = threshold_.next();
    const float depth = depth_.next();
    const float period = period_.next();
    shape_moved_ = threshold_db != last_threshold_db_ || depth != last_depth_ || period != last_period_;
    if (shape_moved_) {
      shape_.threshold = std::pow(10.0, static_cast<double>(threshold_db) / 20.0);
      shape_.depth = depth;
      shape_.period = period;
      last_threshold_db_ = threshold_db;
      last_depth_ = depth;
      last_period_ = period;
    }
    const float frequency = frequency_.next();
    const float width = width_.next();
    const float low = low_.next();
    const float high = high_.next();
    if (tick) design_shelves(frequency, width, low, high);
    ++frame_;
  }

  // Whether another control with the settings taken last would change nothing. The shelves follow only on the next control step.
  bool still() const {
    const std::array<float, 4> color{frequency_.target(), width_.target(), low_.target(), high_.target()};
    const bool flat = color[2] == 0.0F && color[3] == 0.0F;
    return !gliding() && (flat ? !shelves_active_ : shelves_active_ && designed_ == color);
  }

  // One frame with the settings control() took.
  void render(float input_left, float input_right, float &output_left, float &output_right) {
    const dsp::Stereo dry{std::isfinite(input_left) ? static_cast<double>(input_left) : 0.0,
      std::isfinite(input_right) ? static_cast<double>(input_right) : 0.0};
    dsp::Stereo x = dry;
    if (shelves_active_) for (uint32_t index = 0; index < 2; ++index) x = state_.pre[index].process(x, shelves_.pre[index]);
    const dsp::Stereo u = x * dsp::Stereo(drive_gain_);
    dsp::Stereo wet = applied_.hi_quality ? shape_oversampled(state_.curve, applied_.curve, u, shape_moved_) : shape_each(applied_.curve, u);
    shape_moved_ = false;
    if (shelves_active_) for (uint32_t index = 2; index-- > 0;) wet = state_.post[index].process(wet, shelves_.post[index]);
    if (applied_.post_clip != 0) wet = clip_sample(wet);
    wet *= dsp::Stereo(output_gain_);
    for (uint32_t c = 0; c < 2; ++c) {
      if (std::isfinite(wet[c])) continue;
      state_.resetChannel(c);
      wet[c] = 0.0;
    }
    dsp::Stereo dry_path = state_.delayed(dry, latency_frames(applied_.hi_quality, applied_.post_clip));
    aligned_dry_ = dry_path;
    if (applied_.hi_quality) {
      dsp::Stereo twin = dry;
      for (uint32_t stage = 0; stage < (applied_.post_clip != 0 ? 2U : 1U); ++stage) twin = state_.twin[stage].process(twin);
      dry_path += (twin - dry_path) * dsp::Stereo(std::min(1.0, wet_mix_ * (1.0 / kTwinFullMix)));
    }
    const dsp::Stereo output = dsp::flushDenormal(dry_path + (wet - dry_path) * dsp::Stereo(wet_mix_));
    output_left = static_cast<float>(output[0]);
    output_right = static_cast<float>(output[1]);
  }

  bool at_rest() const { return !gliding() && silent(); }

  // The input of the last frame delayed by latency_frames(): what a bypassed device passes, so that bypassing keeps the track in step.
  float aligned_dry(uint32_t channel) const { return static_cast<float>(aligned_dry_[channel]); }

  // The two RBJ shelf designs of the Color curve: the pre-EQ at +gain and the post-EQ at -gain, which inverts it exactly.
  struct Shelves {
    std::array<dsp::BiquadCoefficients, 2> pre{};
    std::array<dsp::BiquadCoefficients, 2> post{};
  };

  static dsp::BiquadCoefficients shelf(bool low, double hz, double q, double gain_db, double rate) {
    const double a = std::pow(10.0, gain_db / 40.0);
    const double w = 2.0 * kPi * std::min(hz, 0.49 * rate) / rate;
    const double c = std::cos(w);
    const double beta = 2.0 * std::sqrt(a) * (std::sin(w) / (2.0 * q));
    const double sign = low ? 1.0 : -1.0;
    const double a0 = (a + 1.0) + sign * (a - 1.0) * c + beta;
    return dsp::BiquadCoefficients{
      a * ((a + 1.0) - sign * (a - 1.0) * c + beta) / a0,
      sign * 2.0 * a * ((a - 1.0) - sign * (a + 1.0) * c) / a0,
      a * ((a + 1.0) - sign * (a - 1.0) * c - beta) / a0,
      -sign * 2.0 * ((a - 1.0) + sign * (a + 1.0) * c) / a0,
      ((a + 1.0) + sign * (a - 1.0) * c - beta) / a0};
  }

  static double color_q(double width) { return 2.0 * std::pow(0.2, std::clamp(width, 0.0, 1.0)); }

 private:
  // Every smoother with the value it follows and its time. One that is missing here follows nothing.
  template <class Kernel, class Visit>
  static void each_smoother(Kernel &kernel, const SaturatorValues &values, const SaturatorConfig &config, Visit visit) {
    visit(kernel.drive_, values.drive_db, 10.0);
    visit(kernel.output_, values.output_db, 10.0);
    visit(kernel.wet_, values.dry_wet, 10.0);
    visit(kernel.frequency_, values.color_frequency_hz, 20.0);
    visit(kernel.width_, values.color_width, 20.0);
    visit(kernel.low_, config.color ? values.color_low_db : 0.0F, 20.0);
    visit(kernel.high_, config.color ? values.color_high_db : 0.0F, 20.0);
    visit(kernel.threshold_, values.bass_threshold_db, 20.0);
    visit(kernel.depth_, values.warp_depth, 20.0);
    visit(kernel.period_, values.warp_period, 20.0);
  }

  bool gliding() const {
    bool gliding = false;
    each_smoother(*this, {}, {}, [&gliding](const auto &smoother, float, double) { gliding = gliding || smoother.settling(); });
    return gliding;
  }

  using Filter = dsp::Biquad<dsp::Stereo>;

  // A curve at twice the rate, between its half-band pair and with the droop of its antialiasing undone.
  struct ShapedStage {
    dsp::PolyphaseIirHalfBand2xOf<dsp::Stereo> oversampler;
    Filter droop;
    std::array<SaturatorAdaa, 2> shapers{};

    bool silent() const { return oversampler.silent() && droop.silent(); }

    void restart() {
      oversampler.reset();
      for (SaturatorAdaa &shaper : shapers) shaper.reset();
    }

    void resetChannel(uint32_t channel) {
      oversampler.resetChannel(channel);
      droop.resetChannel(channel);
      shapers[channel].reset();
    }
  };

  // The same stage with the curve taken out: what the wet path does to a signal too small to shape.
  struct LinearStage {
    dsp::PolyphaseIirHalfBand2xOf<dsp::Stereo> oversampler;
    Filter droop;
    dsp::Stereo previous = dsp::Stereo(0.0);

    bool silent() const { return oversampler.silent() && droop.silent() && dsp::isSilent(previous); }

    void resetChannel(uint32_t channel) {
      oversampler.resetChannel(channel);
      droop.resetChannel(channel);
      previous[channel] = 0.0;
    }

    dsp::Stereo process(dsp::Stereo x) {
      const auto pair = oversampler.up(x);
      const dsp::Stereo first = dsp::Stereo(0.5) * (pair.first + previous);
      const dsp::Stereo second = dsp::Stereo(0.5) * (pair.second + pair.first);
      previous = pair.second;
      return droop.process(oversampler.down(first, second), kDroopCompensation);
    }
  };

  struct State {
    std::array<Filter, 2> pre{};
    std::array<Filter, 2> post{};
    ShapedStage curve;
    ShapedStage clip;
    std::array<LinearStage, 2> twin{};
    std::array<dsp::Stereo, 8> dry_history{};
    uint32_t dry_position = 0;

    void resetChannel(uint32_t channel) {
      for (auto *filters : {&pre, &post}) for (Filter &filter : *filters) filter.resetChannel(channel);
      curve.resetChannel(channel);
      clip.resetChannel(channel);
      for (LinearStage &stage : twin) stage.resetChannel(channel);
      for (dsp::Stereo &sample : dry_history) sample[channel] = 0.0;
    }

    // The input from `frames` samples ago (frames < 8), after storing x.
    dsp::Stereo delayed(dsp::Stereo x, uint32_t frames) {
      dry_history[dry_position] = x;
      const dsp::Stereo out = dry_history[(dry_position + dry_history.size() - frames) % dry_history.size()];
      dry_position = (dry_position + 1) % dry_history.size();
      return out;
    }
  };

  // What the settings in use run; the short dry history holds only input.
  bool silent() const {
    const auto quiet = [](const std::array<Filter, 2> &sections) { return sections[0].silent() && sections[1].silent(); };
    if (shelves_active_ && !(quiet(state_.pre) && quiet(state_.post))) return false;
    if (!applied_.hi_quality) return true;
    return state_.curve.silent() && state_.twin[0].silent() && (applied_.post_clip == 0 || (state_.clip.silent() && state_.twin[1].silent()));
  }

  void initialize(const SaturatorValues &values, const SaturatorConfig &config) {
    each_smoother(*this, values, config, [](auto &smoother, float value, double) { smoother.reset(value); });
    applied_ = config;
    initialized_ = true;
  }

  void apply(const SaturatorValues &values, const SaturatorConfig &config) {
    if (config.hi_quality != applied_.hi_quality || config.curve != applied_.curve || config.post_clip != applied_.post_clip) {
      state_.curve.restart();
      state_.clip.restart();
    }
    if (config.hi_quality != applied_.hi_quality || config.post_clip != applied_.post_clip) {
      state_.curve.droop.reset();
      state_.clip.droop.reset();
      state_.twin = {};
    }
    applied_ = config;
    each_smoother(*this, values, config, [](auto &smoother, float value, double) { smoother.setTarget(value); });
  }

  // Redesigned only when a Color value moved; both shelves are skipped while the curve is flat and settled.
  void design_shelves(float frequency, float width, float low, float high) {
    const std::array<float, 4> now{frequency, width, low, high};
    shelves_active_ = low != 0.0F || high != 0.0F || low_.settling() || high_.settling();
    if (!shelves_active_) {
      for (auto *filters : {&state_.pre, &state_.post}) for (Filter &filter : *filters) filter.reset();
      designed_ = {};
      return;
    }
    if (now == designed_) return;
    designed_ = now;
    const double q = color_q(width);
    shelves_.pre = {shelf(true, frequency, q, low, rate_), shelf(false, frequency, q, high, rate_)};
    shelves_.post = {shelf(true, frequency, q, -static_cast<double>(low), rate_), shelf(false, frequency, q, -static_cast<double>(high), rate_)};
  }

  dsp::Stereo shape_each(uint32_t curve, dsp::Stereo x) const { return {shape_.value(curve, x[0]), shape_.value(curve, x[1])}; }

  dsp::Stereo shape_oversampled(ShapedStage &stage, uint32_t curve, dsp::Stereo x, bool shape_moved) const {
    const auto pair = stage.oversampler.up(x);
    dsp::Stereo first;
    dsp::Stereo second;
    for (uint32_t c = 0; c < 2; ++c) {
      first[c] = stage.shapers[c].process(shape_, curve, pair.first[c], shape_moved);
      second[c] = stage.shapers[c].process(shape_, curve, pair.second[c], false);
    }
    return stage.droop.process(stage.oversampler.down(first, second), kDroopCompensation);
  }

  dsp::Stereo clip_sample(dsp::Stereo x) {
    const uint32_t curve = applied_.post_clip == 1 ? kAnalog : kClip;
    if (!applied_.hi_quality) return shape_each(curve, x);
    // The compensation and the half-band overshoot a clipped peak; Post Clip's job is to bound it, so the last word is a clamp.
    const dsp::Stereo clipped = shape_oversampled(state_.clip, curve, x, false);
    return {std::clamp(clipped[0], -1.0, 1.0), std::clamp(clipped[1], -1.0, 1.0)};
  }

  double rate_ = 48000.0;
  bool initialized_ = false;
  SaturatorConfig applied_{};
  State state_{};
  dsp::Stereo aligned_dry_ = dsp::Stereo(0.0);
  dsp::ParameterSmoother<> drive_, output_, wet_, width_, low_, high_, threshold_, depth_, period_;
  dsp::ParameterSmoother<dsp::SmoothDomain::Log> frequency_;
  SaturatorShape shape_{};
  Shelves shelves_{};
  std::array<float, 4> designed_{};
  bool shelves_active_ = false;
  bool shape_moved_ = false;
  double wet_mix_ = 1.0;
  double drive_gain_ = 1.0;
  double output_gain_ = 1.0;
  float last_drive_db_ = -1000.0F;
  float last_output_db_ = -1000.0F;
  float last_threshold_db_ = 1000.0F;
  float last_depth_ = -1.0F;
  float last_period_ = -1.0F;
  uint32_t frame_ = 0;
};

}  // namespace daw::audio_core
