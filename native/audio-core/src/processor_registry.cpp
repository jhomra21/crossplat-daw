#include "audio_core_internal.h"

namespace {

struct ProcessorImplementation {
  uint32_t kind;
  ProcessorRenderer render;
  // Whether silence in would leave silence out and nothing would be lost by not running it. Null for the effects that may sound on
  // silence: Spectral plays a frozen spectrum, Lo-Fi adds noise.
  bool (*at_rest)(const Core &core, const GraphRevision::Processor &processor);
  // What goes on in a processor at rest: its free-running LFOs and its count of control steps. Null for the effects that have neither.
  void (*rest)(Core &core, GraphRevision::Processor &processor, uint32_t frame, uint32_t frames) = nullptr;
  // Whether it is on and has an LFO that is heard and does not follow the song. Null for the effects without one.
  bool (*free_lfo_heard)(const Core &core, const GraphRevision::Processor &processor) = nullptr;
};

constexpr std::array<ProcessorImplementation, 17> kProcessorImplementations{{
  {DAW_AUDIO_PROCESSOR_KIND_UTILITY, render_utility_processor, utility_at_rest, rest_utility_processor},
  {DAW_AUDIO_PROCESSOR_KIND_SATURATOR, render_saturator_processor, saturator_at_rest, rest_saturator_processor},
  {DAW_AUDIO_PROCESSOR_KIND_EQ, render_eq_processor, eq_at_rest, rest_eq_processor},
  {DAW_AUDIO_PROCESSOR_KIND_CHORUS, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_FLANGER, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_PHASER, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_TREMOLO, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_AUTOPAN, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_ENSEMBLE, render_modulation_processor, modulation_at_rest, rest_modulation_processor, modulation_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_GATE, render_gate_processor, gate_at_rest},
  {DAW_AUDIO_PROCESSOR_KIND_COMPRESSOR, render_compressor_processor, compressor_at_rest},
  {DAW_AUDIO_PROCESSOR_KIND_LIMITER, render_limiter_processor, limiter_at_rest},
  {DAW_AUDIO_PROCESSOR_KIND_DELAY, render_time_effect_processor, time_effect_at_rest, rest_time_effect_processor},
  {DAW_AUDIO_PROCESSOR_KIND_REVERB, render_reverb_processor, reverb_at_rest, rest_reverb_processor, reverb_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_SPECTRAL, render_spectral_processor, nullptr},
  {DAW_AUDIO_PROCESSOR_KIND_AUTOFILTER, render_autofilter_processor, autofilter_at_rest, rest_autofilter_processor, autofilter_free_lfo_heard},
  {DAW_AUDIO_PROCESSOR_KIND_LOFI, render_lofi_processor, nullptr},
}};
}  // namespace

namespace daw::audio_core_internal {

ProcessorRenderer find_processor_renderer(uint32_t kind) {
  for (const ProcessorImplementation &implementation : kProcessorImplementations) {
    if (implementation.kind == kind) return implementation.render;
  }
  return nullptr;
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
