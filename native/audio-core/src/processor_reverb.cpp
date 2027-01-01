#include "audio_core_internal.h"

namespace daw::audio_core_internal {
namespace {

daw::audio_core::ReverbValues read_reverb_values(const Core &core, const GraphRevision::Processor &processor, uint32_t frame) {
  const daw_audio_reverb_state &state = processor.reverb;
  const auto value = [&](uint32_t target, float fallback) {
    return processor_parameter_value(core, processor, target, frame, fallback);
  };
  // An off input cut is the open end of its range, which the kernel does not run; its frequency and automation stay as they are.
  const auto cut_hz = [&](uint32_t on, uint32_t target, float fallback, float open) {
    return on != 0 ? value(target, fallback) : open;
  };
  return {
    .wet = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_WET, state.wet),
    .decay_sec = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_DECAY_SEC, state.decay_sec),
    .pre_delay_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_PRE_DELAY_MS, state.pre_delay_ms),
    .reflections = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTIONS, state.reflections),
    .spin_amount_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTION_MOD_AMOUNT_MS, state.reflection_mod_amount_ms),
    .spin_rate_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTION_MOD_RATE_HZ, state.reflection_mod_rate_hz),
    .shape = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_REFLECTION_SHAPE, state.reflection_shape),
    .diffuse = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_DIFFUSE, state.diffuse),
    .size = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_SIZE, state.size),
    .diffusion = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_DIFFUSION, state.diffusion),
    .low_cut_hz = cut_hz(state.low_cut_on, DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_LOW_CUT_HZ, state.low_cut_hz, DAW_AUDIO_CORE_REVERB_LOW_CUT_HZ_MIN),
    .high_cut_hz = cut_hz(state.high_cut_on, DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_HIGH_CUT_HZ, state.high_cut_hz, DAW_AUDIO_CORE_REVERB_HIGH_CUT_HZ_MAX),
    .low_shelf_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_LOW_SHELF_HZ, state.low_shelf_hz),
    .high_shelf_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_HIGH_SHELF_HZ, state.high_shelf_hz),
    .low_shelf_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_LOW_SHELF_DB, state.low_shelf_db),
    .high_shelf_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_HIGH_SHELF_DB, state.high_shelf_db),
    .chorus_amount_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_CHORUS_AMOUNT_MS, state.chorus_amount_ms),
    .chorus_rate_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_CHORUS_RATE_HZ, state.chorus_rate_hz),
    .stereo_degrees = value(DAW_AUDIO_PROCESSOR_PARAMETER_REVERB_STEREO_WIDTH, state.stereo_width),
  };
}

daw::audio_core::ReverbConfig reverb_config(const daw_audio_reverb_state &state) {
  return {
    .smooth = state.smooth,
    .spin = state.reflection_spin != 0,
    .chorus = state.chorus != 0,
    .high_shelf = state.high_shelf_on != 0,
    .low_shelf = state.low_shelf_on != 0,
    .freeze = state.freeze != 0,
    .flat = state.flat != 0,
    .cut = state.cut != 0,
  };
}

}  // namespace

void render_reverb_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  ReverbHistory &history = core.reverb_histories[processor.reverb_slot];
  const daw::audio_core::ReverbConfig config = reverb_config(processor.reverb);
  const bool bypassed = processor.bypassed != 0 || processor.reverb.enabled == 0;
  const auto control = [&](uint32_t frame) {
    // The kernel takes its controls once per few frames, so the parameter lookups run only then.
    if (history.kernel.control_due()) {
      history.values = read_reverb_values(core, processor, frame);
      history.config = config;
    }
    history.kernel.control(history.values, history.config);
  };
  const auto still = [&](uint32_t frame) {
    return history.kernel.still() && history.config == config && history.values == read_reverb_values(core, processor, frame);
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

void rest_reverb_processor(Core &core, GraphRevision::Processor &processor, uint32_t, uint32_t frames) {
  core.reverb_histories[processor.reverb_slot].kernel.rest(frames);
}

bool reverb_free_lfo_heard(const Core &core, const GraphRevision::Processor &processor) {
  const daw_audio_reverb_state &state = processor.reverb;
  const daw::audio_core::ReverbValues values = read_reverb_values(core, processor, 0);
  return state.enabled != 0 && ((state.reflection_spin != 0 && values.spin_amount_ms != 0.0F) || (state.chorus != 0 && values.chorus_amount_ms != 0.0F));
}

bool reverb_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  return core.reverb_histories[processor.reverb_slot].kernel.at_rest();
}
}  // namespace daw::audio_core_internal
