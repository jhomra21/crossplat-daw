#include "audio_core_internal.h"

namespace daw::audio_core_internal {
namespace {

daw::audio_core::AutoFilterValues autofilter_values(const Core &core, const GraphRevision::Processor &processor, uint32_t frame) {
  const daw_audio_autofilter_state &state = processor.autofilter;
  const auto value = [&](uint32_t target, float fallback) {
    return processor_parameter_value(core, processor, target, frame, fallback);
  };
  return {
    .frequency_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_FREQUENCY_HZ, state.frequency_hz),
    .resonance = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_RESONANCE, state.resonance),
    .drive_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_DRIVE_DB, state.drive_db),
    .mix = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_MIX, state.mix),
    .output_db = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_OUTPUT_DB, state.output_db),
    .env_amount_octaves = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_ENVELOPE_AMOUNT_OCTAVES, state.envelope_amount_octaves),
    .env_attack_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_ENVELOPE_ATTACK_MS, state.envelope_attack_ms),
    .env_release_ms = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_ENVELOPE_RELEASE_MS, state.envelope_release_ms),
    .lfo_rate_hz = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_RATE_HZ, state.lfo_rate_hz),
    .lfo_depth_octaves = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_DEPTH_OCTAVES, state.lfo_depth_octaves),
    .lfo_phase_offset = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_PHASE_OFFSET, state.lfo_phase_offset),
    .lfo_stereo_phase = value(DAW_AUDIO_PROCESSOR_PARAMETER_AUTOFILTER_LFO_STEREO_PHASE, state.lfo_stereo_phase),
  };
}

daw::audio_core::AutoFilterConfig autofilter_config(const daw_audio_autofilter_state &state) {
  return {
    .mode = state.mode,
    .slope = state.slope,
    .waveform = state.lfo_waveform,
    .stereo_mode = state.lfo_stereo_mode,
    .division = state.lfo_division,
    .hi_quality = state.hi_quality != 0,
    .clip = state.clip != 0,
    .env_hold = state.envelope_hold != 0,
    .env_link = state.envelope_link != 0,
    .sync = state.lfo_sync != 0,
  };
}

}  // namespace

void render_autofilter_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  AutoFilterHistory &history = core.autofilter_histories[processor.history_slot];
  if (history.prepared_rate_hz != core.config.sample_rate_hz) {
    history.kernel.prepare(static_cast<double>(core.config.sample_rate_hz));
    history.prepared_rate_hz = core.config.sample_rate_hz;
  }
  const daw::audio_core::AutoFilterConfig config = autofilter_config(processor.autofilter);
  const bool bypassed = processor.bypassed != 0 || processor.autofilter.enabled == 0;
  // The wrapped project frame keeps a looped song's LFO on its bar; the block's start is where a mid-block loop wrap is ignored.
  daw::audio_core::dsp::LfoTransport transport{
    .tempo_bpm = core.transport.tempo_bpm,
    .frame = project_time_frame(core) + static_cast<int64_t>(block.frame),
    .running = core.transport.running != 0,
  };
  const auto control = [&](uint32_t frame) {
    history.kernel.control(autofilter_values(core, processor, frame), config, transport.tempo_bpm);
  };
  const auto still = [&](uint32_t) { return history.kernel.still(); };
  const auto run = [&](uint32_t begin, uint32_t end) {
    for (uint32_t index = begin; index < end; ++index, ++transport.frame) {
      advance_bypass(core, history.bypass, bypassed);
      history.kernel.render(transport, history.bypass, block.left[index], block.right[index], block.left[index], block.right[index]);
    }
  };
  render_processor_block(core, processor, block, control, still, run);
}

void rest_autofilter_processor(Core &core, GraphRevision::Processor &processor, uint32_t frame, uint32_t frames) {
  resolve_processor_parameter_frame(core, processor, frame);
  core.autofilter_histories[processor.history_slot].kernel.rest(
    autofilter_values(core, processor, frame), autofilter_config(processor.autofilter), core.transport.tempo_bpm, frames);
}

bool autofilter_free_lfo_heard(const Core &core, const GraphRevision::Processor &processor) {
  return processor.autofilter.enabled != 0 && processor.autofilter.lfo_sync == 0 && autofilter_values(core, processor, 0).lfo_depth_octaves != 0.0F;
}

bool autofilter_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  return core.autofilter_histories[processor.history_slot].kernel.at_rest();
}
}  // namespace daw::audio_core_internal
