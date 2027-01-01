#include "audio_core_internal.h"

namespace daw::audio_core_internal {

void render_limiter_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  LimiterHistory &history = core.limiter_histories[processor.limiter_slot];
  if (history.prepared_rate_hz != core.config.sample_rate_hz) {
    history.kernel.prepare(static_cast<double>(core.config.sample_rate_hz));
    history.prepared_rate_hz = core.config.sample_rate_hz;
  }
  const daw_audio_limiter_state &state = processor.limiter;
  const daw::audio_core::LimiterConfig config{.lookahead_ms = state.lookahead_ms, .auto_release = state.auto_release != 0};
  const bool bypassed = processor.bypassed != 0 || state.enabled == 0;
  const auto control = [&](uint32_t frame) {
    const auto value = [&](uint32_t target, float fallback) {
      return processor_parameter_value(core, processor, target, frame, fallback);
    };
    history.kernel.control({
      .ceiling_dbtp = value(DAW_AUDIO_PROCESSOR_PARAMETER_LIMITER_CEILING, state.ceiling_dbtp),
      .release_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_LIMITER_RELEASE, state.release_ms),
      .link = value(DAW_AUDIO_PROCESSOR_PARAMETER_LIMITER_LINK, state.link),
      .gain_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_LIMITER_GAIN_DB, state.gain_db),
    }, config);
  };
  const auto still = [&](uint32_t) { return history.kernel.still(); };
  const auto run = [&](uint32_t begin, uint32_t end) {
    for (uint32_t index = begin; index < end; ++index) {
      advance_bypass(core, history.bypass, bypassed);
      history.kernel.render(history.bypass, block.left[index], block.right[index], block.left[index], block.right[index]);
      note_gain_reduction(core, processor, block);
    }
  };
  render_processor_block(core, processor, block, control, still, run);
}

bool limiter_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  return core.limiter_histories[processor.limiter_slot].kernel.at_rest(processor.limiter.auto_release != 0);
}
}  // namespace daw::audio_core_internal
