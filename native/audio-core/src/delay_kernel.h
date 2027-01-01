#pragma once

// Delay DSP kernel, independent of the audio-core graph so it can be measured on its own.
//
// Signal path per channel: read the line (a 4-point Hermite tap), then write input + feedback into the same slot, so the loop is
// exactly the delay time. The feedback is soft-limited (transparent below -6 dBFS), may cross to the other channel (Ping Pong) and
// goes through an optional band-pass before the line, inside the loop, so every repeat is filtered. Freeze stops the input,
// closes the loop at unity and takes the limiter, the band-pass and the fractional part of the delay out of the loop so the loop
// content stays as it is. A change of delay time follows Repitch (the delay slews, so the pitch glides like a tape), Fade (a
// second tap crossfades in) or Jump (the delay moves at once). Sync resolves a division, its feel and an offset against the tempo.
// Arithmetic runs in double; the lines store float and the smoothers round to float, so the legacy worklet reproduces it.
#include "dsp/numeric_safety.h"
#include "dsp/parameter_smoother.h"
#include "state_copy.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <new>

namespace daw::audio_core {

struct DelayConfig {
  bool link = true;       // the right channel follows the left channel's time
  bool ping_pong = false;
  bool freeze = false;
  bool filter = false;
  uint32_t smoothing = 0;  // how a change of time is followed: 0 Repitch, 1 Fade, 2 Jump
  std::array<bool, 2> sync{{true, true}};
  std::array<uint32_t, 2> division{{2, 2}};  // index into the division table
  std::array<uint32_t, 2> feel{{0, 0}};      // 0 straight, 1 dotted, 2 triplet
  bool operator==(const DelayConfig &) const = default;
};

struct DelayValues {
  std::array<float, 2> time_ms{{250.0F, 250.0F}};
  std::array<float, 2> offset_percent{{0.0F, 0.0F}};  // swing of a synced time
  float feedback = 0.25F;
  float dry_wet = 0.2F;
  float filter_hz = 1000.0F;
  float filter_width = 5.0F;  // octaves
  double tempo_bpm = 0.0;     // 0 when the host has not sent a tempo yet: kDefaultTempoBpm is used
  bool operator==(const DelayValues &) const = default;
};

class DelayKernel {
 public:
  // Frames between control updates: the delay targets and the band-pass design are taken once per tick.
  static constexpr uint32_t kControlFrames = 8;
  static constexpr double kMinimumDelayMs = 1.0;
  static constexpr double kMaximumDelayMs = 5000.0;
  static constexpr double kDefaultTempoBpm = 120.0;
  static constexpr std::array<double, 6> kDivisionBeats{0.125, 0.25, 0.5, 1.0, 2.0, 4.0};
  static constexpr std::array<double, 3> kFeelScale{1.0, 1.5, 2.0 / 3.0};
  // Repitch: the delay approaches its target with this time constant, at most kRepitchMaxSlope frames per frame, which keeps the
  // pitch of a repeat between 0.5 and 1.5 of the original however far the time moves.
  static constexpr double kRepitchGlideMs = 120.0;
  static constexpr double kRepitchMaxSlope = 0.5;
  static constexpr double kFadeMs = 40.0;
  // A retarget smaller than this does not start a fade.
  static constexpr double kFadeThresholdFrames = 0.01;
  // Below this level the loop is linear; above it the feedback bends towards 1.
  static constexpr double kLimiterKnee = 0.5;
  static constexpr double kPi = 3.14159265358979323846;

  // Allocates both lines for the longest time from the sample rate (the control thread's job).
  bool prepare(double sample_rate) {
    rate_ = sample_rate;
    uint32_t capacity = 8;
    const double needed = std::ceil(kMaximumDelayMs * 0.001 * sample_rate) + 8.0;
    while (capacity < needed) capacity <<= 1;
    arena_.reset(new (std::nothrow) float[2U * static_cast<size_t>(capacity)]());
    if (!arena_) return false;
    capacity_ = capacity;
    write_ = 0;
    feedback_.prepare(rate_, 20.0);
    wet_.prepare(rate_, 10.0);
    filter_hz_.prepare(rate_, 30.0);
    filter_width_.prepare(rate_, 30.0);
    filter_amount_.prepare(rate_, 20.0);
    freeze_.prepare(rate_, 30.0);
    glide_ = 1.0 - std::exp(-1000.0 / (kRepitchGlideMs * rate_));
    fade_step_ = 1.0 / (kFadeMs * 0.001 * rate_);
    initialized_ = false;
    reset();
    return true;
  }

  void copy_lines(StateCopy &copy, uint32_t frames) {
    for (uint32_t channel = 0; channel < 2; ++channel) {
      copy.ring(arena_.get() + static_cast<size_t>(channel) * capacity_, capacity_, 1, write_, frames);
    }
  }

  void reset() {
    std::fill_n(arena_.get(), 2U * static_cast<size_t>(capacity_), 0.0F);
    write_ = 0;
    silent_frames_ = 0;
    for (auto &state : filter_state_) state = {};
    frame_ = 0;
    initialized_ = false;
  }

  // `frames` of silence at rest: only the control steps go on, so a change that comes with the next sound takes effect in time.
  void rest(uint32_t frames) { frame_ += frames; }

  // The values and config are read once per kControlFrames: the caller builds them only when this is true.
  bool control_due() const { return (frame_ & (kControlFrames - 1U)) == 0U; }

  // Whole lines of silence have been written, so nothing is left to repeat, and the delay stands at its time (Fade leaves a move
  // under its threshold undone).
  bool at_rest() const {
    if (gliding()) return false;
    for (const Head &head : head_) if (std::fabs(head.target - head.to) > kFadeThresholdFrames || head.t < 1.0) return false;
    for (const FilterState &state : filter_state_) if (filter_active_ && !(dsp::isSilent(state.first) && dsp::isSilent(state.second))) return false;
    return silent_frames_ >= capacity_;
  }

  // One frame: its settings, then its sound.
  void process(const DelayValues &values, const DelayConfig &config, float input_left, float input_right, float &output_left, float &output_right) {
    control(values, config);
    render(input_left, input_right, output_left, output_right);
  }

  // Takes the settings of the next frame, when they are due, and moves the smoothers, the read positions and the band-pass on by it.
  void control(const DelayValues &values, const DelayConfig &config) {
    const bool tick = control_due();
    if (tick) apply(values, config);
    const double feedback = feedback_.next();
    wet_now_ = wet_.next();
    freeze_now_ = freeze_.next();
    filter_amount_now_ = filter_amount_.next();
    filter_hz_value_ = filter_hz_.next();
    filter_width_value_ = filter_width_.next();
    if (tick) design_filter();
    advance_filter();
    if (filter_amount_now_ <= 0.0 && filter_active_) {
      for (auto &state : filter_state_) state = {};
      filter_active_ = false;
    }
    if (filter_amount_now_ > 0.0) filter_active_ = true;
    loop_gain_ = feedback + (1.0 - feedback) * freeze_now_;
    input_gain_ = 1.0 - freeze_now_;
    for (Head &head : head_) advance_head(head);
  }

  // Whether another control with the same settings would change nothing, now and at the next step.
  bool still() const {
    if (gliding() || slope_ != BandPass{} || filter_hz_value_ != designed_hz_ || filter_width_value_ != designed_width_) return false;
    for (const Head &head : head_) if (head.to != head.target || head.t < 1.0) return false;
    return true;
  }

  // One frame with the settings control() took.
  void render(float input_left, float input_right, float &output_left, float &output_right) {
    // While the settings stand still, a frame after a reset goes on from the values it would start from anyway.
    initialized_ = true;
    const std::array<double, 2> dry{
      std::isfinite(input_left) ? static_cast<double>(input_left) : 0.0, std::isfinite(input_right) ? static_cast<double>(input_right) : 0.0};
    const std::array<double, 2> tap{read_tap(0), read_tap(1)};
    std::array<double, 2> mixed{};
    bool written = false;
    for (uint32_t channel = 0; channel < 2; ++channel) {
      const double source = ping_pong_ ? tap[1 - channel] : tap[channel];
      const double limited = soft_limit(source);
      const double line_in = dry[channel] * input_gain_ + loop_gain_ * (limited + freeze_now_ * (source - limited));
      const double shaped = filter_active_ ? line_in + filter_amount_now_ * (band_pass(channel, line_in) - line_in) : line_in;
      const float stored = dsp::flushDenormal(static_cast<float>(shaped));
      arena_[static_cast<size_t>(channel) * capacity_ + (write_ & (capacity_ - 1U))] = stored;
      written = written || stored != 0.0F;
      mixed[channel] = dry[channel] * (1.0 - wet_now_) + tap[channel] * wet_now_;
    }
    silent_frames_ = written ? 0U : std::min(silent_frames_ + 1U, capacity_);
    ++write_;
    ++frame_;
    output_left = static_cast<float>(dsp::finiteOrReset(*this, mixed[0]));
    output_right = static_cast<float>(dsp::finiteOrReset(*this, mixed[1]));
  }

 private:
  // A delay as the hermite read takes it: whole frames back from the last one written, and the part of a frame beyond them.
  struct Tap {
    uint32_t whole = 1;
    double part = 0.0;
  };

  // One channel's read position. Repitch moves `to` along its slew; Fade keeps the outgoing `from` and crossfades with t.
  struct Head {
    double target = 0.0;
    double from = 0.0;
    double to = 0.0;
    double t = 1.0;
    Tap incoming{};
    Tap outgoing{};
  };

  // The two integrator states of a zero-delay-feedback state variable filter.
  // The band-pass's damping (1 / Q) and the three products of its zero-delay-feedback solution, as they stand this frame.
  struct BandPass {
    double damping = 0.0, first = 0.0, second = 0.0, third = 0.0;
    bool operator==(const BandPass &) const = default;
  };

  struct FilterState {
    double first = 0.0, second = 0.0;
  };

  void apply(const DelayValues &values, const DelayConfig &config) {
    ping_pong_ = config.ping_pong;
    smoothing_ = config.smoothing;
    const float freeze = config.freeze ? 1.0F : 0.0F;
    const float filter_amount = config.filter && !config.freeze ? 1.0F : 0.0F;
    std::array<double, 2> target{};
    for (uint32_t channel = 0; channel < 2; ++channel) target[channel] = delay_frames(values, config, config.link ? 0U : channel);
    if (!initialized_) {
      feedback_.reset(values.feedback);
      wet_.reset(values.dry_wet);
      filter_hz_.reset(values.filter_hz);
      filter_width_.reset(values.filter_width);
      filter_amount_.reset(filter_amount);
      freeze_.reset(freeze);
      filter_hz_value_ = values.filter_hz;
      filter_width_value_ = values.filter_width;
      for (uint32_t channel = 0; channel < 2; ++channel) head_[channel] = {.target = target[channel], .from = target[channel], .to = target[channel]};
      return;
    }
    feedback_.setTarget(values.feedback);
    wet_.setTarget(values.dry_wet);
    filter_hz_.setTarget(values.filter_hz);
    filter_width_.setTarget(values.filter_width);
    filter_amount_.setTarget(filter_amount);
    freeze_.setTarget(freeze);
    for (uint32_t channel = 0; channel < 2; ++channel) head_[channel].target = target[channel];
  }

  double delay_frames(const DelayValues &values, const DelayConfig &config, uint32_t source) const {
    double ms = values.time_ms[source];
    if (config.sync[source]) {
      const double bpm = values.tempo_bpm > 0.0 ? values.tempo_bpm : kDefaultTempoBpm;
      const double beats = kDivisionBeats[std::min<uint32_t>(config.division[source], kDivisionBeats.size() - 1)]
        * kFeelScale[std::min<uint32_t>(config.feel[source], kFeelScale.size() - 1)];
      ms = beats * 60000.0 / bpm * (1.0 + values.offset_percent[source] / 100.0);
    }
    return std::clamp(ms, kMinimumDelayMs, kMaximumDelayMs) * 0.001 * rate_;
  }

  bool gliding() const {
    for (const auto *smoother : {&feedback_, &wet_, &filter_width_, &filter_amount_, &freeze_}) if (smoother->settling()) return true;
    return filter_hz_.settling();
  }

  // Where a delay is read. A frozen loop reads whole frames, because a fractional read filters the content on every pass.
  // The read happens before the frame's write, so a delay of d frames is age d - 1.
  Tap tap_at(double frames) const {
    const double age = frames + freeze_now_ * (std::round(frames) - frames) - 1.0;
    const uint32_t whole = static_cast<uint32_t>(age);
    return {whole, age - whole};
  }

  void advance_head(Head &head) const {
    if (smoothing_ == 2U) {
      head.to = head.target;
      head.t = 1.0;
    } else if (smoothing_ == 0U) {
      const double step = std::clamp((head.target - head.to) * glide_, -kRepitchMaxSlope, kRepitchMaxSlope);
      head.to = std::fabs(head.target - head.to) < kFadeThresholdFrames ? head.target : head.to + step;
      head.t = 1.0;
    } else if (head.t >= 1.0) {
      if (std::fabs(head.target - head.to) > kFadeThresholdFrames) {
        head.from = head.to;
        head.to = head.target;
        head.t = 0.0;
      }
    } else {
      head.t = std::min(1.0, head.t + fade_step_);
    }
    head.incoming = tap_at(head.to);
    if (head.t < 1.0) head.outgoing = tap_at(head.from);
  }

  double read_tap(uint32_t channel) const {
    const Head &head = head_[channel];
    const double incoming = hermite(channel, head.incoming);
    if (head.t >= 1.0) return incoming;
    return std::sqrt(head.t) * incoming + std::sqrt(1.0 - head.t) * hermite(channel, head.outgoing);
  }

  float sample(uint32_t channel, uint32_t age) const {
    return arena_[static_cast<size_t>(channel) * capacity_ + ((write_ - 1U - age) & (capacity_ - 1U))];
  }

  // Catmull-Rom between the two samples around the delay. The minimum delay keeps every tap inside the written history.
  double hermite(uint32_t channel, const Tap &tap) const {
    const double t = tap.part;
    const double p0 = sample(channel, tap.whole - 1U), p1 = sample(channel, tap.whole), p2 = sample(channel, tap.whole + 1U), p3 = sample(channel, tap.whole + 2U);
    const double c1 = 0.5 * (p2 - p0);
    const double c2 = p0 - 2.5 * p1 + 2.0 * p2 - 0.5 * p3;
    const double c3 = 0.5 * (p3 - p0) + 1.5 * (p1 - p2);
    return ((c3 * t + c2) * t + c1) * t + p1;
  }

  // Linear up to the knee, then a tanh that approaches 1: the slope is continuous at the knee.
  static double soft_limit(double x) {
    const double magnitude = std::fabs(x);
    if (magnitude <= kLimiterKnee) return x;
    return std::copysign(kLimiterKnee + (1.0 - kLimiterKnee) * std::tanh((magnitude - kLimiterKnee) / (1.0 - kLimiterKnee)), x);
  }

  // Band-pass with constant 0 dB peak gain; the width is the -3 dB bandwidth in octaves. It is a topology-preserving state variable
  // filter (Zavalishin; Cytomic) with the response of the RBJ band-pass of the same centre and bandwidth, but its states are the
  // integrators' charges, so a centre that moves while the loop rings keeps the signal continuous. The coefficients are designed
  // once per tick, when a value moved, and walked to the new design over the next tick's frames: a step every kControlFrames would
  // put a line at fs / kControlFrames on everything the loop carries.
  void design_filter() {
    if (filter_hz_value_ == designed_hz_ && filter_width_value_ == designed_width_) {
      // The walk ends here. This also happens in the middle of a glide, whose last steps are smaller than a float can show.
      band_pass_ = design_;
      slope_ = {};
      return;
    }
    const bool first_design = designed_hz_ == 0.0F;
    designed_hz_ = filter_hz_value_;
    designed_width_ = filter_width_value_;
    const double omega = 2.0 * kPi * std::clamp(static_cast<double>(filter_hz_value_), 20.0, rate_ * 0.49) / rate_;
    const double sine = std::sin(omega);
    design_.damping = 2.0 * std::sinh(0.5 * std::log(2.0) * filter_width_value_ * omega / sine);
    const double g = std::tan(0.5 * omega);
    design_.first = 1.0 / (1.0 + g * (g + design_.damping));
    design_.second = g * design_.first;
    design_.third = g * design_.second;
    if (first_design) band_pass_ = design_;
    slope_ = {(design_.damping - band_pass_.damping) / kControlFrames, (design_.first - band_pass_.first) / kControlFrames,
      (design_.second - band_pass_.second) / kControlFrames, (design_.third - band_pass_.third) / kControlFrames};
  }

  void advance_filter() {
    band_pass_ = {band_pass_.damping + slope_.damping, band_pass_.first + slope_.first, band_pass_.second + slope_.second,
      band_pass_.third + slope_.third};
  }

  double band_pass(uint32_t channel, double input) {
    FilterState &state = filter_state_[channel];
    const double residual = input - state.second;
    const double band = band_pass_.first * state.first + band_pass_.second * residual;
    const double low = state.second + band_pass_.second * state.first + band_pass_.third * residual;
    state.first = dsp::flushDenormal(2.0 * band - state.first);
    state.second = dsp::flushDenormal(2.0 * low - state.second);
    return band_pass_.damping * band;
  }

  double rate_ = 48000.0;
  double glide_ = 1.0;
  double fade_step_ = 1.0;
  std::unique_ptr<float[]> arena_;
  uint32_t capacity_ = 8;
  uint32_t write_ = 0;
  uint32_t silent_frames_ = 0;  // how long only silence has been written, up to the capacity
  std::array<Head, 2> head_{};
  dsp::ParameterSmoother<> feedback_;
  dsp::ParameterSmoother<> wet_;
  dsp::ParameterSmoother<dsp::SmoothDomain::Log> filter_hz_;
  dsp::ParameterSmoother<> filter_width_;
  dsp::ParameterSmoother<> filter_amount_;
  dsp::ParameterSmoother<> freeze_;
  // Where the smoothers stand at this frame.
  double wet_now_ = 0.0;
  double freeze_now_ = 0.0;
  double filter_amount_now_ = 0.0;
  double loop_gain_ = 0.0;
  double input_gain_ = 1.0;
  float filter_hz_value_ = 1000.0F;
  float filter_width_value_ = 5.0F;
  float designed_hz_ = 0.0F;
  float designed_width_ = 0.0F;
  BandPass design_{};
  BandPass band_pass_{};
  BandPass slope_{};
  std::array<FilterState, 2> filter_state_{};
  bool filter_active_ = false;
  bool ping_pong_ = false;
  uint32_t smoothing_ = 0;
  uint32_t frame_ = 0;
  bool initialized_ = false;
};

}  // namespace daw::audio_core
