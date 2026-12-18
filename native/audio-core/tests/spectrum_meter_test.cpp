// The spectrum meter, the one implementation both hosts compile: calibration, independence from the delivery rate, and
// slicing the transform changing nothing, bit for bit. One ctest per group (argv[1]).
#include "daw/spectrum_meter.h"

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string_view>
#include <vector>

namespace {

using daw::audio_core::SpectrumChannel;
using daw::audio_core::SpectrumMeter;

constexpr uint32_t kRate = 48000;
constexpr double kTwoPi = 6.283185307179586;
int failures = 0;

void check(bool ok, const char *what, double actual = 0.0, double expected = 0.0) {
  if (ok) return;
  ++failures;
  std::fprintf(stderr, "FAIL: %s (actual %.6f, expected %.6f)\n", what, actual, expected);
}

// Feeds a sine in `block` frame deliveries and analyses after each, as the Mac host does per drain.
void feed_sine(SpectrumMeter &meter, double hertz, double amplitude, uint32_t block, uint32_t blocks, uint64_t &frame) {
  std::vector<float> samples(block);
  for (uint32_t index = 0; index < blocks; ++index) {
    for (uint32_t sample = 0; sample < block; ++sample) {
      samples[sample] = static_cast<float>(amplitude * std::sin(kTwoPi * hertz * static_cast<double>(frame + sample) / kRate));
    }
    frame += block;
    meter.Push(samples.data(), samples.data(), block);
    meter.Analyze(block, kRate);
  }
}

std::vector<double> decibels(const SpectrumMeter &meter) {
  std::vector<double> result(meter.BinCount());
  for (uint32_t bin = 0; bin < meter.BinCount(); ++bin) result[bin] = meter.Decibels(bin);
  return result;
}

// A sine of amplitude A reads 20*log10(A) dBFS at its peak, and the peak's interpolated frequency is its own.
void calibration() {
  for (const double hertz : {100.0, 1000.0, 10000.0}) {
    for (const double level : {-6.0, -20.0, -60.0}) {
      SpectrumMeter meter;
      uint64_t frame = 0;
      feed_sine(meter, hertz, std::pow(10.0, level / 20.0), 128, 300, frame);
      const auto bins = decibels(meter);
      const auto peak = static_cast<uint32_t>(std::max_element(bins.begin(), bins.end()) - bins.begin());
      const auto [offset, peak_level] = SpectrumMeter::InterpolatedPeak(bins[peak - 1], bins[peak], bins[peak + 1]);
      check(std::fabs(peak_level - level) <= 0.5, "the peak reads the sine's level", peak_level, level);
      check(std::fabs((peak + offset) * kRate / 2048.0 - hertz) <= kRate / 2048.0 / 2.0, "the peak sits at the sine's frequency",
        (peak + offset) * kRate / 2048.0, hertz);
      const float display = meter.Level(peak);
      check(std::fabs(display * 90.0 - 90.0 - bins[peak]) < 1e-4, "Level maps -90..0 dBFS onto 0..1", display * 90.0 - 90.0, bins[peak]);
    }
  }
}

// The same audio delivered in 128- and 512-frame blocks reads the same after the same elapsed time.
void delivery_rate() {
  const auto peak_after = [](uint32_t block, uint32_t blocks, uint32_t silent) {
    SpectrumMeter meter;
    uint64_t frame = 0;
    feed_sine(meter, 1000.0, 0.5, block, blocks, frame);
    const std::vector<float> zeros(block, 0.0F);
    for (uint32_t index = 0; index < silent; ++index) {
      meter.Push(zeros.data(), zeros.data(), block);
      meter.Analyze(block, kRate);
    }
    const auto bins = decibels(meter);
    return *std::max_element(bins.begin(), bins.end());
  };
  const double fine = peak_after(128, 36, 20);
  const double coarse = peak_after(512, 9, 5);
  check(std::fabs(fine - coarse) <= 0.5, "the reading does not depend on the delivery rate", fine, coarse);
}

// Slicing the transform changes nothing: after every analysis of a run (averaging included) the sliced meter's levels and
// decibels equal the one-shot meter's bit for bit, for each block size, channel and butterfly budget.
void sliced_equals_one_shot() {
  for (const uint32_t block_size : {2U, 512U, 1024U, 2048U, 4096U, 8192U, 16384U}) {
    for (const SpectrumChannel channel : {SpectrumChannel::kBoth, SpectrumChannel::kLeft, SpectrumChannel::kRight}) {
      for (const uint32_t budget : {1U, 7U, 100U, 4096U, 1000000U}) {
        if (budget < 100U && block_size > 2048U) continue;  // a one-butterfly budget over 16384 points is millions of calls
        SpectrumMeter whole, sliced;
        whole.Configure(block_size, channel);
        sliced.Configure(block_size, channel);
        std::vector<float> left(300), right(300);
        uint64_t frame = 0;
        for (uint32_t round = 0; round < 5; ++round) {
          for (uint32_t sample = 0; sample < left.size(); ++sample, ++frame) {
            const double time = static_cast<double>(frame) / kRate;
            left[sample] = static_cast<float>(0.3 * std::sin(kTwoPi * 440.0 * time) + 0.01 * std::sin(kTwoPi * 7919.0 * time));
            right[sample] = static_cast<float>(0.1 * std::sin(kTwoPi * 3000.0 * time));
          }
          whole.Push(left.data(), right.data(), 300);
          sliced.Push(left.data(), right.data(), 300);
          whole.Analyze(300 + round, kRate);
          sliced.Begin(300 + round, kRate);
          uint32_t calls = 1;
          while (!sliced.Advance(budget)) ++calls;
          check(!sliced.Advance(budget), "a finished analysis does not complete twice");
          bool same = true;
          for (uint32_t bin = 0; bin < whole.BinCount(); ++bin) {
            same = same && std::bit_cast<uint32_t>(whole.Level(bin)) == std::bit_cast<uint32_t>(sliced.Level(bin))
              && std::bit_cast<uint64_t>(whole.Decibels(bin)) == std::bit_cast<uint64_t>(sliced.Decibels(bin));
          }
          check(same, "sliced bins equal one-shot bins", block_size, budget);
          if (round == 0 && budget == 100U && block_size == 16384U) check(calls > 1, "a small budget needs several calls", calls, 2.0);
        }
      }
    }
  }
}

// The history keeps the newest frames, a reset forgets them and the averaging, and a settings change restarts the averaging.
void history_and_reset() {
  SpectrumMeter meter;
  const std::vector<float> loud(2048, 0.5F), quiet(2048, 0.0F);
  meter.Push(loud.data(), loud.data(), 2048);
  meter.Analyze(2048, kRate);
  const double heard = meter.Decibels(0);
  check(heard > -30.0, "a constant reads at bin 0", heard, 0.0);
  meter.Reset();
  meter.Push(quiet.data(), quiet.data(), 2048);
  meter.Analyze(2048, kRate);
  check(meter.Level(0) == 0.0F, "a reset forgets the averaging and the history", meter.Level(0), 0.0);
  meter.Push(loud.data(), loud.data(), 2048);
  meter.Analyze(2048, kRate);
  meter.Configure(2048, SpectrumChannel::kBoth);
  check(meter.Level(0) > 0.0F, "the same settings keep the reading", meter.Level(0), 1.0);
  meter.Configure(2048, SpectrumChannel::kLeft);
  check(meter.Level(0) == 0.0F, "a new channel restarts the reading", meter.Level(0), 0.0);
  meter.Configure(1024, SpectrumChannel::kLeft);
  check(meter.FftSize() == 1024 && meter.BinCount() == 512 && meter.Level(0) == 0.0F, "a new block size restarts the reading", meter.Level(0), 0.0);
}

}  // namespace

int main(int argc, char **argv) {
  const std::string_view group = argc > 1 ? argv[1] : "";
  if (group == "calibration") calibration();
  else if (group == "delivery-rate") delivery_rate();
  else if (group == "sliced") sliced_equals_one_shot();
  else if (group == "history-and-reset") history_and_reset();
  else {
    std::fprintf(stderr, "unknown group\n");
    return 2;
  }
  return failures == 0 ? 0 : 1;
}
