#include "audio_core_internal.h"

namespace daw::audio_core_internal {
namespace {

daw::audio_core::DelayValues read_delay_values(const Core &core, const GraphRevision::Processor &processor, uint32_t frame) {
  const daw_audio_delay_state &state = processor.delay;
  const auto value = [&](uint32_t target, float fallback) {
    return processor_parameter_value(core, processor, target, frame, fallback);
  };
  return {
    .time_ms = {value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_TIME_LEFT_MS, state.time_left_ms),
      value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_TIME_RIGHT_MS, state.time_right_ms)},
    .offset_percent = {value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_OFFSET_LEFT_PERCENT, state.offset_left_percent),
      value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_OFFSET_RIGHT_PERCENT, state.offset_right_percent)},
    .feedback = value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FEEDBACK, state.feedback),
    .dry_wet = value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_DRY_WET, state.dry_wet),
    .filter_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FILTER_HZ, state.filter_hz),
    .filter_width = value(DAW_AUDIO_PROCESSOR_PARAMETER_DELAY_FILTER_WIDTH, state.filter_width),
    .tempo_bpm = core.transport.tempo_bpm,
  };
}

daw::audio_core::DelayConfig delay_config(const daw_audio_delay_state &state) {
  return {
    .link = state.link != 0,
    .ping_pong = state.ping_pong != 0,
    .freeze = state.freeze != 0,
    .filter = state.filter_enabled != 0,
    .smoothing = state.smoothing,
    .sync = {state.sync_left != 0, state.sync_right != 0},
    .division = {state.division_left, state.division_right},
    .feel = {state.feel_left, state.feel_right},
  };
}

}  // namespace

void render_delay_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  DelayHistory &history = core.delay_histories[processor.delay_slot];
  const daw::audio_core::DelayConfig config = delay_config(processor.delay);
  const bool bypassed = processor.delay.enabled == 0 || processor.bypassed != 0;
  const auto control = [&](uint32_t frame) {
    // The kernel takes its controls once per few frames, so the parameter lookups run only then.
    if (history.kernel.control_due()) {
      history.values = read_delay_values(core, processor, frame);
      history.config = config;
    }
    history.kernel.control(history.values, history.config);
  };
  const auto still = [&](uint32_t frame) {
    return history.kernel.still() && history.config == config && history.values == read_delay_values(core, processor, frame);
  };
  const auto run = [&](uint32_t begin, uint32_t end) {
    for (uint32_t index = begin; index < end; ++index) {
      const float dry_left = std::isfinite(block.left[index]) ? block.left[index] : 0.0F;
      const float dry_right = std::isfinite(block.right[index]) ? block.right[index] : 0.0F;
      float left = 0.0F;
      float right = 0.0F;
      history.kernel.render(dry_left, dry_right, left, right);
      advance_bypass(core, history.bypass, bypassed);
      block.left[index] = left + (dry_left - left) * history.bypass;
      block.right[index] = right + (dry_right - right) * history.bypass;
    }
  };
  render_processor_block(core, processor, block, control, still, run);
}

void rest_time_effect_processor(Core &core, GraphRevision::Processor &processor, uint32_t, uint32_t frames) {
  core.delay_histories[processor.delay_slot].kernel.rest(frames);
}

bool time_effect_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  return core.delay_histories[processor.delay_slot].kernel.at_rest();
}
}  // namespace daw::audio_core_internal
