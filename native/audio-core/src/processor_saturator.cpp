#include "audio_core_internal.h"

namespace daw::audio_core_internal {
namespace {

daw::audio_core::SaturatorValues read_saturator_values(const Core &core, const GraphRevision::Processor &processor, uint32_t frame) {
  const daw_audio_saturator_state &state = processor.saturator;
  const auto value = [&](uint32_t target, float fallback) { return processor_parameter_value(core, processor, target, frame, fallback); };
  return {
    .drive_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_DRIVE_DB, state.drive_db),
    .output_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_OUTPUT_DB, state.output_db),
    .dry_wet = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_DRY_WET, state.dry_wet),
    .color_frequency_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_COLOR_FREQUENCY_HZ, state.color_frequency_hz),
    .color_width = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_COLOR_WIDTH, state.color_width),
    .color_low_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_COLOR_LOW_DB, state.color_low_db),
    .color_high_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_COLOR_HIGH_DB, state.color_high_db),
    .bass_threshold_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_BASS_THRESHOLD_DB, state.bass_threshold_db),
    .warp_depth = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_WARP_DEPTH, state.warp_depth),
    .warp_period = value(DAW_AUDIO_PROCESSOR_PARAMETER_SATURATOR_WARP_PERIOD, state.warp_period),
  };
}

}  // namespace

void render_saturator_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  SaturatorHistory &history = core.saturator_histories[processor.history_slot];
  const daw::audio_core::SaturatorConfig config{.curve = processor.saturator.curve, .post_clip = processor.saturator.post_clip,
    .hi_quality = processor.saturator.hi_quality != 0, .color = processor.saturator.color != 0};
  const bool bypassed = processor.bypassed != 0 || processor.saturator.enabled == 0;
  const auto control = [&](uint32_t frame) {
    // The kernel takes its controls once per few frames, so the parameter lookups run only then.
    if (history.kernel.control_due()) {
      history.values = read_saturator_values(core, processor, frame);
      history.config = config;
    }
    history.kernel.control(history.values, history.config);
  };
  const auto still = [&](uint32_t frame) {
    return history.kernel.still() && history.config == config && history.values == read_saturator_values(core, processor, frame);
  };
  const auto run = [&](uint32_t begin, uint32_t end) {
    for (uint32_t index = begin; index < end; ++index) {
      float left = 0.0F;
      float right = 0.0F;
      history.kernel.render(block.left[index], block.right[index], left, right);
      advance_bypass(core, history.bypass, bypassed);
      block.left[index] = bypass_mix(left, history.kernel.aligned_dry(0), history.bypass);
      block.right[index] = bypass_mix(right, history.kernel.aligned_dry(1), history.bypass);
    }
    history.kernel.skip_controls(end - begin - 1);
  };
  render_processor_block(core, processor, block, control, still, run);
}

void rest_saturator_processor(Core &core, GraphRevision::Processor &processor, uint32_t, uint32_t frames) {
  core.saturator_histories[processor.history_slot].kernel.skip_controls(frames);
}

bool saturator_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  return core.saturator_histories[processor.history_slot].kernel.at_rest();
}
}  // namespace daw::audio_core_internal
