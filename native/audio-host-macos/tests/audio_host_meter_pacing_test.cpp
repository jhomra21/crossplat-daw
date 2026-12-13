#include "daw/audio_host_macos.h"
#include "daw/audio_core.h"
#include "daw/audio_core_instrument_wire.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <thread>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;
using daw::audio_host_macos::AudioHost;
using daw::audio_host_macos::GraphRevisionStatusCode;

// The host's meter thread drains at most this often (main.cpp).
constexpr auto kMeterInterval = 33ms;

void AppendLeU32(std::vector<std::uint8_t>& bytes, const std::uint32_t value) {
  for (std::uint32_t shift = 0; shift < 32; shift += 8) bytes.push_back(static_cast<std::uint8_t>(value >> shift));
}

void AppendLeU64(std::vector<std::uint8_t>& bytes, const std::uint64_t value) {
  for (std::uint32_t shift = 0; shift < 64; shift += 8) bytes.push_back(static_cast<std::uint8_t>(value >> shift));
}

void AppendLeFloat(std::vector<std::uint8_t>& bytes, const float value) {
  std::uint32_t encoded = 0;
  std::memcpy(&encoded, &value, sizeof(encoded));
  AppendLeU32(bytes, encoded);
}

void AppendBe(std::vector<std::uint8_t>& bytes, const std::uint64_t value, const int width) {
  for (int index = width - 1; index >= 0; --index) bytes.push_back(static_cast<std::uint8_t>(value >> (index * 8)));
}

// Track nodes 1..tracks, each feeding the master node tracks + 1 at unity gain.
std::vector<std::uint8_t> GraphSnapshot(const std::uint32_t revision, const std::uint32_t tracks) {
  std::vector<std::uint8_t> payload;
  AppendLeU32(payload, DAW_AUDIO_CORE_WASM_GRAPH_ENVELOPE_VERSION);
  AppendLeU32(payload, revision);
  AppendLeU32(payload, tracks + 1);
  AppendLeU32(payload, tracks);
  AppendLeU32(payload, 0);
  AppendLeU32(payload, 0);
  const auto append_node = [&payload](const std::uint64_t id, const std::uint32_t kind) {
    AppendLeU64(payload, id);
    AppendLeU32(payload, kind);
    AppendLeU32(payload, DAW_AUDIO_GRAPH_LAYOUT_STEREO);
    AppendLeU32(payload, DAW_AUDIO_GRAPH_LAYOUT_STEREO);
    AppendLeU32(payload, 0);
    AppendLeU32(payload, 0);
    for (std::size_t field = 0; field < 36; ++field) AppendLeU32(payload, 0);
    AppendLeU64(payload, 0);
    AppendLeFloat(payload, 0.0F);
    AppendLeFloat(payload, 0.0F);
    AppendLeU32(payload, 0);
    AppendLeU32(payload, 0);
  };
  for (std::uint32_t track = 1; track <= tracks; ++track) append_node(track, 1);
  append_node(tracks + 1, 6);
  for (std::uint32_t track = 1; track <= tracks; ++track) {
    AppendLeU64(payload, tracks + 1 + track);
    AppendLeU64(payload, track);
    AppendLeU64(payload, tracks + 1);
    AppendLeU64(payload, 0);
    AppendLeFloat(payload, 1.0F);
    AppendLeU32(payload, DAW_AUDIO_GRAPH_EDGE_POST_FADER);
    AppendLeU32(payload, 0);
    AppendLeU32(payload, 0);
  }
  std::vector<std::uint8_t> frame;
  AppendBe(frame, revision, 8);
  AppendBe(frame, payload.size(), 4);
  frame.insert(frame.end(), payload.begin(), payload.end());
  return frame;
}

struct Rig {
  AudioHost host;
  std::array<float, 4> left{};
  std::array<float, 4> right{};
  std::array<float, 4> output_left{};
  std::array<float, 4> output_right{};

  explicit Rig(const std::uint32_t tracks = 1) {
    assert(host.Configure({.device_uid = "diagnostic", .sample_rate_hz = 48000, .max_frames_per_block = 4, .channel_count = 2, .revision = 1}));
    assert(host.PrepareGraphRevision(2, GraphSnapshot(2, tracks)).code == GraphRevisionStatusCode::kPrepared);
    assert(host.PublishGraphRevision(2).code == GraphRevisionStatusCode::kPublished);
    assert(host.SetTransport(1, false, 0));
    assert(host.StartDiagnosticMode());
  }

  void Render(const float left_level, const float right_level) {
    left.fill(left_level);
    right.fill(right_level);
    const std::array<const float*, 2> input{left.data(), right.data()};
    const std::array<float*, 2> output{output_left.data(), output_right.data()};
    assert(host.ProcessPlanar(input, output, 4));
  }
};

// One block per millisecond for a second. Block 500 clips, every other block is quiet.
// Returns the meter frames a consumer sees when it drains with the given pacing.
struct Observed {
  std::size_t frames = 0;
  float peak = 0.0F;
  std::size_t clipped_frames = 0;
  std::chrono::milliseconds elapsed{0};
};

Observed ObserveSecond(const bool paced) {
  Rig rig;
  std::atomic<bool> running = true;
  std::thread producer([&] {
    for (int block = 0; block < 1000; ++block) {
      rig.Render(0.1F, block == 500 ? 1.2F : 0.1F);
      std::this_thread::sleep_for(1ms);
    }
    running.store(false, std::memory_order_release);
    rig.host.WakeMeterWait();
  });
  Observed observed;
  const auto started = Clock::now();
  auto not_before = Clock::time_point{};
  const auto drain = [&] {
    if (const auto batch = rig.host.DrainMeterBatch()) {
      ++observed.frames;
      for (std::uint32_t index = 0; index < batch->entry_count; ++index) {
        observed.peak = std::max(observed.peak, batch->entries[index].right_peak);
        if (batch->entries[index].right_peak >= 1.0F) ++observed.clipped_frames;
      }
    }
  };
  while (running.load(std::memory_order_acquire)) {
    if (!rig.host.WaitForMeterBatch(&running, paced ? not_before : Clock::time_point{})) continue;
    drain();
    not_before = Clock::now() + kMeterInterval;
  }
  producer.join();
  observed.elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started);
  drain();
  return observed;
}

void TestBlocksInOneWindowFoldToLatestRmsAndMaximumPeak() {
  Rig rig;
  rig.Render(0.25F, 0.1F);
  rig.Render(0.25F, -1.2F);
  rig.Render(0.25F, 0.5F);
  const auto batch = rig.host.DrainMeterBatch();
  assert(batch && batch->entry_count == 2);
  for (std::uint32_t index = 0; index < batch->entry_count; ++index) {
    assert(batch->entries[index].right_peak > 1.19F && batch->entries[index].right_peak < 1.21F);
    assert(batch->entries[index].right_rms > 0.49F && batch->entries[index].right_rms < 0.51F);
  }
  assert(!rig.host.DrainMeterBatch());
}

void TestSingleClippedBlockSurvivesPacedDrainsAtALowerFrameRate() {
  const auto unpaced = ObserveSecond(false);
  const auto paced = ObserveSecond(true);
  const auto rate = [](const Observed& observed) { return 1000.0 * static_cast<double>(observed.frames) / static_cast<double>(observed.elapsed.count()); };
  std::fprintf(stderr, "meter frames for 1000 blocks: unpaced=%zu (%.1f/s) paced=%zu (%.1f/s)\n",
    unpaced.frames, rate(unpaced), paced.frames, rate(paced));
  assert(paced.peak > 1.19F && paced.peak < 1.21F);
  assert(paced.clipped_frames >= 1);
  // One frame for the first block, which is not paced, and one for the final drain after the loop.
  assert(paced.frames <= static_cast<std::size_t>(paced.elapsed / kMeterInterval) + 2);
  assert(unpaced.frames > paced.frames * 3);
}

// 64 nodes at one block per millisecond is 64 events per block, more than the queue holds in under 16 blocks,
// so a 33 ms pacing wait would overflow it unless the wait ends early. The clipped block comes after the queue would have filled.
void TestFullGraphAtSmallBuffersLosesNoEventAcrossAPacedWindow() {
  constexpr std::uint32_t kTracks = 63;
  constexpr int kBlocks = 40;
  constexpr int kClippedBlock = 24;
  Rig rig(kTracks);
  std::atomic<bool> running = true;
  std::thread producer([&] {
    // Absolute deadlines keep the cadence from drifting with sleep overshoot.
    const auto started = Clock::now();
    for (int block = 0; block < kBlocks; ++block) {
      std::this_thread::sleep_until(started + block * 1ms);
      rig.Render(0.1F, block == kClippedBlock ? 1.2F : 0.1F);
    }
    running.store(false, std::memory_order_release);
    rig.host.WakeMeterWait();
  });
  float peak = 0.0F;
  std::array<bool, kTracks + 1> clipped{};
  std::array<float, kTracks + 1> latest_rms{};
  const auto drain = [&] {
    const auto batch = rig.host.DrainMeterBatch();
    if (!batch) return;
    for (std::uint32_t index = 0; index < batch->entry_count; ++index) {
      const auto& entry = batch->entries[index];
      peak = std::max(peak, entry.right_peak);
      clipped[entry.node_id - 1] = clipped[entry.node_id - 1] || entry.right_peak >= 1.0F;
      latest_rms[entry.node_id - 1] = entry.right_rms;
    }
  };
  auto not_before = Clock::time_point{};
  while (running.load(std::memory_order_acquire)) {
    if (!rig.host.WaitForMeterBatch(&running, not_before)) continue;
    drain();
    not_before = Clock::now() + kMeterInterval;
  }
  producer.join();
  drain();
  // The master sums every track: 63 tracks at 1.2 peak at the clip, 63 at 0.1 RMS on the last block.
  assert(peak > 75.5F && peak < 75.7F);
  for (std::uint32_t track = 0; track < kTracks; ++track) {
    assert(clipped[track]);
    // The last block is quiet, so each track's latest RMS shows its final event arrived too.
    assert(latest_rms[track] > 0.09F && latest_rms[track] < 0.11F);
  }
  assert(clipped[kTracks] && latest_rms[kTracks] > 6.2F && latest_rms[kTracks] < 6.4F);
}

void TestStopInterruptsThePacingWait() {
  Rig rig;
  std::atomic<bool> running = true;
  rig.Render(0.1F, 0.1F);
  std::thread stopper([&] {
    std::this_thread::sleep_for(20ms);
    running.store(false, std::memory_order_release);
    rig.host.WakeMeterWait();
  });
  const auto started = Clock::now();
  rig.host.WaitForMeterBatch(&running, started + 30s);
  stopper.join();
  assert(Clock::now() - started < 5s);
}

}  // namespace

int main() {
  TestBlocksInOneWindowFoldToLatestRmsAndMaximumPeak();
  TestSingleClippedBlockSurvivesPacedDrainsAtALowerFrameRate();
  TestFullGraphAtSmallBuffersLosesNoEventAcrossAPacedWindow();
  TestStopInterruptsThePacingWait();
  std::fprintf(stderr, "audio host meter pacing tests passed\n");
  return 0;
}
