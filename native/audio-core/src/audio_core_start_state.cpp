#include "audio_core_internal.h"

namespace daw::audio_core_internal {
namespace {

using daw::audio_core::StateCopy;

template <typename T, std::size_t Count>
void copy_owned(StateCopy &copy, OwnedSlots<T, Count> &slots) {
  for (std::size_t index = 0; index < Count; ++index) if (slots.find(index) != nullptr) copy.slot(slots, index);
}

void copy_lines(DelayHistory &history, StateCopy &copy, uint32_t frames) { history.kernel.copy_lines(copy, frames); }
void copy_lines(ReverbHistory &history, StateCopy &copy, uint32_t frames) { history.kernel.copy_lines(copy, frames); }
void copy_lines(ModulationHistory &history, StateCopy &copy, uint32_t frames) {
  history.chorus.copy_lines(copy, frames);
  history.ensemble.copy_lines(copy, frames);
}

// Owners of delay lines, with the rows of the lines.
template <typename T, std::size_t Count>
void copy_owned_lines(StateCopy &copy, OwnedSlots<T, Count> &slots, uint32_t frames) {
  for (std::size_t index = 0; index < Count; ++index) {
    T *slot = slots.find(index);
    if (slot == nullptr) continue;
    copy_lines(*slot, copy, frames);
    copy.slot(slots, index);
  }
}

// Everything the callback changes while it renders `frames` frames of a graph with no fade under way.
void copy_state(Core &core, StateCopy &copy, uint32_t frames) {
  copy.object(core.transport);
  copy.object(core.transport_running);
  copy.object(core.last_event_sequence);
  copy.object(*core.active_sample_sources);
  copy.object(core.utility_history);
  copy.object(core.graph_write_frame);
  copy.object(core.delay_cut);
  copy.object(core.completed_graph_frame);
  copy.object(core.latency_budget);
  copy.object(core.latency_shrunk_revision);
  copy.object(core.latency_completed_revision);
  copy.object(core.processor_rest);
  copy.object(core.node_folds);
  copy.object(core.mixer_latches);
  copy.object(core.mixer_ramps);
  copy.object(core.edge_ramps[core.edge_ramp_bank]);
  copy.object(core.graph_tap_histories);
  for (Core::TapHistory &tap : core.graph_tap_histories) {
    if (tap.live.capacity == 0) continue;
    for (std::size_t channel = 0; channel < 2; ++channel) {
      copy.ring(tap.live.samples + channel * tap.live.capacity, tap.live.capacity, 1, core.graph_write_frame, frames);
    }
  }
  copy_owned(copy, core.processor_overrides);
  copy_owned(copy, core.instrument_runtime);
  copy_owned(copy, core.utility_histories);
  copy_owned(copy, core.saturator_histories);
  copy_owned(copy, core.eq_histories);
  copy_owned(copy, core.limiter_histories);
  copy_owned(copy, core.gate_histories);
  copy_owned(copy, core.compressor_histories);
  copy_owned(copy, core.spectral_histories);
  copy_owned(copy, core.spectral_inputs);
  copy_owned(copy, core.autofilter_histories);
  copy_owned(copy, core.lofi_histories);
  copy_owned_lines(copy, core.modulation_histories, frames);
  copy_owned_lines(copy, core.delay_histories, frames);
  copy_owned_lines(copy, core.reverb_histories, frames);
}

// runtime_slot_renderable without its count of stale references, which is for the callback.
bool holds(const RuntimeSlot &slot, uint32_t generation) {
  return slot.state.load(std::memory_order_acquire) == kSlotActive && slot.generation.load(std::memory_order_acquire) == generation;
}

// A fade retires what it ends, and a retired slot cannot be taken back.
bool fades_under_way(const Core &core) {
  const GraphRevision &graph = *core.published_graph;
  for (uint32_t node = 0; node < graph.total_node_count(); ++node) {
    const uint32_t slot = graph.node_slots[node];
    if (node >= graph.node_count && holds(core.node_slots[slot], graph.node_generations[node])) return true;
    if (core.node_dips[slot].phase != Core::kDipNone || core.node_blends[slot].partner != 0) return true;
  }
  for (uint32_t index = graph.processor_count; index < graph.total_processor_count(); ++index) {
    const auto &processor = graph.processors[index];
    if (holds(core.processor_slots[processor.history_slot], processor.generation)) return true;
  }
  for (uint32_t index = 0; index < graph.spectral_predecessor_count; ++index) {
    const auto &processor = graph.spectral_predecessors[index];
    if (holds(core.processor_slots[processor.history_slot], processor.generation)) return true;
  }
  return false;
}

}  // namespace

bool save_start_state(Core &core, uint32_t index, uint32_t frames) {
  if (core.published_revision == 0 || core.prepared_revision != 0 || core.transport.running != 0 || core.delay_cut.on || core.delay_cut.level > 0.0F
    || fades_under_way(core)) return false;
  StateCopy measure;
  copy_state(core, measure, frames);
  auto &slot = core.start_states[index];
  slot.reset(new (std::nothrow) daw::audio_core::SecondState);
  if (!slot) return false;
  daw::audio_core::SecondState &start = *slot;
  start.frames = frames;
  start.bytes.reset(new (std::nothrow) std::byte[measure.size()]);
  start.objects.reset(new (std::nothrow) void *[measure.object_count()]);
  if (start.bytes && start.objects) {
    StateCopy save(StateCopy::Mode::kSave, start);
    copy_state(core, save, frames);
    if (save.complete()) return true;
  }
  slot.reset();
  return false;
}

void swap_start_state(Core &core, uint32_t index) {
  if (!core.start_states[index]) return;
  StateCopy swap(StateCopy::Mode::kSwap, *core.start_states[index]);
  copy_state(core, swap, core.start_states[index]->frames);
}

bool free_lfo_heard(const Core &core) {
  const GraphRevision &graph = *core.published_graph;
  for (uint32_t index = 0; index < graph.processor_count; ++index) if (processor_free_lfo_heard(core, graph.processors[index])) return true;
  for (uint32_t node = 0; node < graph.node_count; ++node) {
    if (graph.nodes[node].kind != DAW_AUDIO_GRAPH_NODE_INSTRUMENT || graph.nodes[node].instrument.kind != DAW_AUDIO_INSTRUMENT_KIND_SYNTH) continue;
    const daw_audio_synth_state &synth = (*core.published_instrument_configs)[node].synth;
    if (synth.lfo_enabled != 0 && synth.lfo_free_running != 0) return true;
  }
  return false;
}

}  // namespace daw::audio_core_internal
