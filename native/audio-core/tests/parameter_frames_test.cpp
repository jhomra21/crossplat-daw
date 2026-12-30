// Parameter values are resolved when they can have changed, not on every frame. The ways that could go wrong, for each effect:
//   events    an event inside a block is applied late, or only the first of several is
//   values    a block that carries one value per frame is read at its first frame only
//   over      an event stops overriding the per-frame values under it before the block ends
//   one       a block with a single value is missed, or outlives an event over it
//   held      the last value is not held through the blocks that carry none
// The reference renders the same automation one frame per block, where every frame starts a block and is resolved anew.
#include "dsp_harness_rig.h"

#include <cstdio>
#include <cstring>

namespace {

using namespace harness;

constexpr uint32_t kBlock = 128;
constexpr uint32_t kBlocks = 200;

enum class Lane { Held, Events, Values, Over, One };
constexpr std::array<Lane, 5> kLanes{Lane::Events, Lane::Values, Lane::Over, Lane::One, Lane::Held};

struct Automation {
  std::vector<float> values;  // none, one, or one per frame
  std::vector<daw_audio_processor_event> events;
};

void process(Rig &rig, uint32_t target, const float *input, uint32_t frames, const Automation &automation, float *left, float *right) {
  const float *inputs[]{input, input};
  float *outputs[]{left, right};
  const daw_audio_processor_parameter_block values{.processor_instance_id = 1, .frame_count = static_cast<uint32_t>(automation.values.size()),
    .parameter_count = 1, .parameter_targets = &target, .values = automation.values.data()};
  const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = frames, .channel_count = 2,
    .input_bus_count = 1, .inputs = inputs, .outputs = outputs, .graph_revision = 1,
    .parameter_block_count = automation.values.empty() ? 0U : 1U, .parameter_blocks = automation.values.empty() ? nullptr : &values,
    .event_count = static_cast<uint32_t>(automation.events.size()), .events = automation.events.empty() ? nullptr : automation.events.data()};
  if (daw_audio_core_process(rig.core(), &block) != DAW_AUDIO_CORE_OK) std::abort();
}

}  // namespace

int main() {
  const std::vector<float> input = noise(1, 0.25, kBlocks * kBlock);
  for (const HarnessEffectState &effect : kHarnessEffectStates) {
    const Sweep &sweep = sweep_of(effect.name);
    const auto value = [&](uint32_t seed) {
      return static_cast<float>(sweep.low + (sweep.high - sweep.low) * (0.5 + 0.5 * std::sin(0.9 * static_cast<double>(seed))));
    };
    Rig whole(effect, 48000, {sweep.target});
    Rig single(effect, 48000, {sweep.target});
    uint32_t differing = 0;
    for (uint32_t index = 0; index < kBlocks; ++index) {
      const Lane lane = kLanes[index % kLanes.size()];
      Automation automation;
      if (lane == Lane::One) automation.values.push_back(value(index));
      if (lane == Lane::Values || lane == Lane::Over) for (uint32_t n = 0; n < kBlock; ++n) automation.values.push_back(value(1000 * index + n));
      if (lane == Lane::Events || lane == Lane::Over || lane == Lane::One) {
        for (const uint32_t frame : {17U, 18U, 90U}) {
          automation.events.push_back({.processor_instance_id = 1, .parameter_target = sweep.target, .frame_offset = frame, .value = value(7 * index + frame)});
        }
      }
      const float *samples = input.data() + static_cast<size_t>(index) * kBlock;
      std::array<float, kBlock> left{}, right{};
      process(whole, sweep.target, samples, kBlock, automation, left.data(), right.data());
      const daw_audio_processor_event *latest = nullptr;
      for (uint32_t n = 0; n < kBlock; ++n) {
        Automation frame;
        if (!automation.values.empty()) frame.values.push_back(automation.values[automation.values.size() == 1 ? 0 : n]);
        for (const daw_audio_processor_event &event : automation.events) {
          if (event.frame_offset != n) continue;
          latest = &event;
          frame.events.push_back(event);
          frame.events.back().frame_offset = 0;
        }
        // An event holds to the end of its block, which the one-frame blocks after it have to be told.
        if (latest != nullptr) frame.values.assign(1, latest->value);
        float reference_left = 0.0F, reference_right = 0.0F;
        process(single, sweep.target, samples + n, 1, frame, &reference_left, &reference_right);
        differing += std::memcmp(&reference_left, &left[n], sizeof(float)) != 0 || std::memcmp(&reference_right, &right[n], sizeof(float)) != 0;
      }
    }
    char label[120];
    std::snprintf(label, sizeof(label), "%s: automation inside a block, frames that differ from one-frame blocks", effect.name);
    expect(differing == 0, label, differing);
  }
  return failures == 0 ? 0 : 1;
}
