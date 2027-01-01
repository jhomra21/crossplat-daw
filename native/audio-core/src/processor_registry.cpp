#include "audio_core_internal.h"

namespace {

struct ProcessorImplementation {
  uint32_t kind;
  ProcessorFrameRenderer render;
  // Whether silence in would leave silence out and nothing would be lost by not running it. Null for the effects that may sound on
  // silence: Spectral plays a frozen spectrum, Lo-Fi adds noise.
  bool (*at_rest)(const Core &core, const GraphRevision::Processor &processor);
  // What goes on in a processor at rest: its free-running LFOs and its count of control steps. Null for the effects that have neither.
  void (*rest)(Core &core, GraphRevision::Processor &processor, uint32_t frame, uint32_t frames) = nullptr;
  ProcessorBlockRenderer render_block = nullptr;
  // Whether it is on and has an LFO that is heard and does not follow the song. Null for the effects without one.
  bool (*free_lfo_heard)(const Core &core, const GraphRevision::Processor &processor) = nullptr;
};

constexpr std::array<ProcessorImplementation, 17> kProcessorImplementations{{
  {DAW_AUDIO_PROCESSOR_KIND_UTILITY, render_utility_processor, utility_at_rest, rest_utility_processor},
  {DAW_AUDIO_PROCESSOR_KIND_SATURATOR, nullptr, saturator_at_rest, rest_saturator_processor, render_saturator_block},
  {DAW_AUDIO_PROCESSOR_KIND_EQ, nullptr, eq_at_rest, rest_eq_processor, render_eq_block},
  {DAW_AUDIO_PROCESSOR_KIND_CHORUS, nullptr, modulation_at_rest, rest_modulation_processor, render_chorus_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_FLANGER, nullptr, modulation_at_rest, rest_modulation_processor, render_chorus_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_PHASER, nullptr, modulation_at_rest, rest_modulation_processor, render_phaser_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_TREMOLO, nullptr, modulation_at_rest, rest_modulation_processor, render_amplitude_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_AUTOPAN, nullptr, modulation_at_rest, rest_modulation_processor, render_amplitude_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_ENSEMBLE, nullptr, modulation_at_rest, rest_modulation_processor, render_ensemble_block, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_GATE, nullptr, gate_at_rest, nullptr, render_gate_block},
  {DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR, nullptr, compressor_at_rest, nullptr, render_compressor_block},
  {DAW_AUDIO_PROCESSOR_KIND_LIMITER, nullptr, limiter_at_rest, nullptr, render_limiter_block},
  {DAW_AUDIO_PROCESSOR_KIND_DELAY, nullptr, time_effect_at_rest, rest_time_effect_processor, render_delay_block},
  {DAW_AUDIO_PROCESSOR_KIND_REVERB, nullptr, reverb_at_rest, rest_reverb_processor, render_reverb_block, reverb_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_SPECTRAL, render_spectral_processor, nullptr},
  {DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER, nullptr, autofilter_at_rest, rest_autofilter_processor, render_autofilter_block, autofilter_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_LOFI, render_lofi_processor, nullptr},
}};
}  // namespace

namespace daw::audio_core_internal {

ProcessorRenderer find_processor_renderer(uint32_t kind) {
  for (const ProcessorImplementation &implementation : kProcessorImplementations) {
    if (implementation.kind == kind) return {implementation.render, implementation.render_block};
  }
  return {};
}

bool processor_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  for (const ProcessorImplementation &implementation : kProcessorImplementations) {
    if (implementation.kind == processor.kind) return implementation.at_rest != nullptr && implementation.at_rest(core, processor);
  }
  return false;
}

void rest_processor(Core &core, GraphRevision::Processor &processor, uint32_t frame, uint32_t frames) {
  for (const ProcessorImplementation &implementation : kProcessorImplementations) {
    if (implementation.kind != processor.kind) continue;
    if (implementation.rest != nullptr) implementation.rest(core, processor, frame, frames);
    return;
  }
}

bool processor_free_lfo_heard(const Core &core, const GraphRevision::Processor &processor) {
  if (processor.bypassed != 0) return false;
  for (const ProcessorImplementation &implementation : kProcessorImplementations) {
    if (implementation.kind == processor.kind) return implementation.free_lfo_heard != nullptr && implementation.free_lfo_heard(core, processor);
  }
  return false;
}
}  // namespace daw::audio_core_internal
