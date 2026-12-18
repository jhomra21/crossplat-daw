#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <utility>
#include <vector>

namespace daw::audio_core {

inline constexpr uint32_t kMaximumSpectrumFftSize = 16384;
inline constexpr double kSpectrumFloorDb = -90.0;
inline constexpr double kSpectrumAveragingSeconds = 0.1;

enum class SpectrumChannel : uint32_t { kBoth = 0, kLeft = 1, kRight = 2 };

// Windowed-FFT level meter: a sine of amplitude A reads 20*log10(A) dBFS at its bin centre, and the per-bin power
// relaxes toward each new block with a time constant in seconds of audio, so the reading does not depend on how often
// analyses run. One thread owns it: it keeps the newest frames pushed, and an analysis runs in whole (Analyze) or in
// slices of butterflies (Begin, then Advance until it returns true). Slices run the same arithmetic in the same order as
// the whole, so both give identical bins. Every buffer is allocated at construction, so no member allocates afterwards.
class SpectrumMeter {
 public:
  SpectrumMeter()
    : window_(kMaximumSpectrumFftSize), real_(kMaximumSpectrumFftSize), imaginary_(kMaximumSpectrumFftSize),
      power_(kMaximumSpectrumFftSize / 2U, 0.0), history_left_(kMaximumSpectrumFftSize, 0.0F),
      history_right_(kMaximumSpectrumFftSize, 0.0F) {
    BuildWindow();
  }

  [[nodiscard]] uint32_t FftSize() const noexcept { return size_; }
  [[nodiscard]] uint32_t BinCount() const noexcept { return size_ / 2U; }
  [[nodiscard]] bool Running() const noexcept { return running_; }

  // Forgets the averaging and the history.
  void Reset() {
    has_previous_ = false;
    running_ = false;
    history_count_ = 0;
    std::fill(history_left_.begin(), history_left_.end(), 0.0F);
    std::fill(history_right_.begin(), history_right_.end(), 0.0F);
  }

  // Appends frames to the history, which keeps the newest kMaximumSpectrumFftSize.
  void Push(const float *left, const float *right, const uint32_t frames) {
    const uint32_t count = std::min(frames, kMaximumSpectrumFftSize);
    const uint32_t retained = std::min(history_count_, kMaximumSpectrumFftSize - count);
    if (retained > 0) {
      std::copy(history_left_.begin() + (history_count_ - retained), history_left_.begin() + history_count_, history_left_.begin());
      std::copy(history_right_.begin() + (history_count_ - retained), history_right_.begin() + history_count_, history_right_.begin());
    }
    for (uint32_t frame = 0; frame < count; ++frame) {
      history_left_[retained + frame] = left[frame];
      history_right_[retained + frame] = right[frame];
    }
    history_count_ = retained + count;
  }

  // A power-of-two block size up to kMaximumSpectrumFftSize. A change of either setting restarts the averaging; the
  // history is kept.
  void Configure(const uint32_t block_size, const SpectrumChannel channel) {
    if (block_size == size_ && channel == channel_) return;
    if (block_size != size_) {
      size_ = block_size;
      BuildWindow();
    }
    channel_ = channel;
    std::fill(power_.begin(), power_.end(), 0.0);
    has_previous_ = false;
    running_ = false;
  }

  // Starts an analysis of the newest FftSize() frames, zero-padded in front until the history has filled.
  // elapsed_frames is the audio delivered since the previous analysis. A running analysis is abandoned.
  void Begin(const uint64_t elapsed_frames, const uint32_t sample_rate_hz) {
    const uint32_t available = std::min(history_count_, size_);
    const uint32_t first = history_count_ - available;
    const uint32_t padding = size_ - available;
    for (uint32_t index = 0; index < padding; ++index) real_[index] = 0.0 * window_[index];
    for (uint32_t index = 0; index < available; ++index) {
      const double left = history_left_[first + index];
      const double right = history_right_[first + index];
      real_[padding + index] = (channel_ == SpectrumChannel::kLeft ? left
        : channel_ == SpectrumChannel::kRight ? right : (left + right) * 0.5) * window_[padding + index];
    }
    std::fill(imaginary_.begin(), imaginary_.begin() + size_, 0.0);
    const double elapsed_seconds = static_cast<double>(elapsed_frames) / sample_rate_hz;
    blend_ = has_previous_ ? 1.0 - std::exp(-std::max(elapsed_seconds, 0.0) / kSpectrumAveragingSeconds) : 1.0;
    ReorderBits();
    stage_length_ = 2;
    stage_start_ = 0;
    stage_offset_ = 0;
    running_ = true;
  }

  // Runs up to max_butterflies of the started analysis; true when it completed in this call.
  bool Advance(uint32_t max_butterflies) {
    if (!running_) return false;
    for (; stage_length_ <= size_; stage_length_ <<= 1U, stage_start_ = 0) {
      const uint32_t half = stage_length_ / 2U;
      if (stage_start_ == 0 && stage_offset_ == 0) {
        const double angle = -2.0 * kPi / static_cast<double>(stage_length_);
        step_real_ = std::cos(angle);
        step_imaginary_ = std::sin(angle);
      }
      for (; stage_start_ < size_; stage_start_ += stage_length_, stage_offset_ = 0) {
        if (stage_offset_ == 0) {
          twiddle_real_ = 1.0;
          twiddle_imaginary_ = 0.0;
        }
        for (; stage_offset_ < half; ++stage_offset_) {
          if (max_butterflies == 0) return false;
          --max_butterflies;
          const uint32_t even = stage_start_ + stage_offset_;
          const uint32_t odd = even + half;
          const double product_real = twiddle_real_ * real_[odd] - twiddle_imaginary_ * imaginary_[odd];
          const double product_imaginary = twiddle_real_ * imaginary_[odd] + twiddle_imaginary_ * real_[odd];
          real_[odd] = real_[even] - product_real;
          imaginary_[odd] = imaginary_[even] - product_imaginary;
          real_[even] += product_real;
          imaginary_[even] += product_imaginary;
          const double next_twiddle_real = twiddle_real_ * step_real_ - twiddle_imaginary_ * step_imaginary_;
          twiddle_imaginary_ = twiddle_real_ * step_imaginary_ + twiddle_imaginary_ * step_real_;
          twiddle_real_ = next_twiddle_real;
        }
      }
    }
    Finish();
    return true;
  }

  void Analyze(const uint64_t elapsed_frames, const uint32_t sample_rate_hz) {
    Begin(elapsed_frames, sample_rate_hz);
    Advance(UINT32_MAX);
  }

  [[nodiscard]] double Decibels(const uint32_t bin) const noexcept {
    return 10.0 * std::log10(std::max(power_[bin], std::numeric_limits<double>::min()));
  }

  // Display value 0..1 across kSpectrumFloorDb..0 dBFS.
  [[nodiscard]] float Level(const uint32_t bin) const noexcept {
    return static_cast<float>(std::clamp((Decibels(bin) - kSpectrumFloorDb) / -kSpectrumFloorDb, 0.0, 1.0));
  }

  // Parabolic fit through the dB values either side of a local maximum: the peak's offset from the centre bin (in
  // bins) and its level in dB.
  [[nodiscard]] static std::pair<double, double> InterpolatedPeak(const double left, const double centre, const double right) noexcept {
    const double curvature = left - 2.0 * centre + right;
    if (curvature >= 0.0) return {0.0, centre};
    const double offset = 0.5 * (left - right) / curvature;
    return {offset, centre - 0.25 * (left - right) * offset};
  }

 private:
  static constexpr double kPi = 3.14159265358979323846;

  void BuildWindow() {
    double sum = 0.0;
    for (uint32_t index = 0; index < size_; ++index) {
      const double progress = static_cast<double>(index) / static_cast<double>(size_ - 1U);
      window_[index] = 0.42 - 0.5 * std::cos(2.0 * kPi * progress) + 0.08 * std::cos(4.0 * kPi * progress);
      sum += window_[index];
    }
    amplitude_scale_ = 2.0 / sum;
  }

  void ReorderBits() {
    for (uint32_t index = 1, reversed = 0; index < size_; ++index) {
      uint32_t bit = size_ >> 1U;
      for (; reversed & bit; bit >>= 1U) reversed ^= bit;
      reversed ^= bit;
      if (index < reversed) {
        std::swap(real_[index], real_[reversed]);
        std::swap(imaginary_[index], imaginary_[reversed]);
      }
    }
  }

  void Finish() {
    for (uint32_t bin = 0; bin < BinCount(); ++bin) {
      // The one-sided amplitude of bin 0 has no mirrored half.
      const double scale = bin == 0 ? amplitude_scale_ * 0.5 : amplitude_scale_;
      const double amplitude = std::hypot(real_[bin], imaginary_[bin]) * scale;
      const double power = amplitude * amplitude;
      power_[bin] = std::isfinite(power) ? power_[bin] + blend_ * (power - power_[bin]) : 0.0;
    }
    has_previous_ = true;
    running_ = false;
  }

  uint32_t size_ = 2048;
  SpectrumChannel channel_ = SpectrumChannel::kBoth;
  std::vector<double> window_, real_, imaginary_, power_;
  std::vector<float> history_left_, history_right_;
  uint32_t history_count_ = 0;
  double amplitude_scale_ = 0.0;
  bool has_previous_ = false;
  // The started analysis: its blend, and where its butterflies stand.
  bool running_ = false;
  double blend_ = 1.0;
  uint32_t stage_length_ = 2, stage_start_ = 0, stage_offset_ = 0;
  double step_real_ = 0.0, step_imaginary_ = 0.0, twiddle_real_ = 1.0, twiddle_imaginary_ = 0.0;
};

}  // namespace daw::audio_core
