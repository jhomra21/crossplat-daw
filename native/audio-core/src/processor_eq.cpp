#include "audio_core_internal.h"

namespace daw::audio_core_internal {

BiquadCoefficients rbj_coefficients(uint32_t type, float frequency_hz, float q, float gain_db, uint32_t sample_rate_hz) {
  const float frequency = std::fmin(frequency_hz, static_cast<float>(sample_rate_hz) * 0.49F);
  const float omega = 6.2831853071795864769F * frequency / static_cast<float>(sample_rate_hz);
  const float cosine = std::cos(omega);
  const float sine = std::sin(omega);
  const float alpha = sine / (2.0F * q);
  const float amplitude = std::pow(10.0F, gain_db / 40.0F);
  const float root_amplitude = std::sqrt(amplitude);
  float b0 = 1.0F;
  float b1 = 0.0F;
  float b2 = 0.0F;
  float a0 = 1.0F;
  float a1 = 0.0F;
  float a2 = 0.0F;
  if (type == DAW_AUDIO_EQ_BAND_LOWPASS) {
    b0 = (1.0F - cosine) * 0.5F; b1 = 1.0F - cosine; b2 = b0; a0 = 1.0F + alpha; a1 = -2.0F * cosine; a2 = 1.0F - alpha;
  } else if (type == DAW_AUDIO_EQ_BAND_HIGHPASS) {
    b0 = (1.0F + cosine) * 0.5F; b1 = -(1.0F + cosine); b2 = b0; a0 = 1.0F + alpha; a1 = -2.0F * cosine; a2 = 1.0F - alpha;
  } else if (type == DAW_AUDIO_EQ_BAND_BANDPASS) {
    b0 = alpha; b2 = -alpha; a0 = 1.0F + alpha; a1 = -2.0F * cosine; a2 = 1.0F - alpha;
  } else if (type == DAW_AUDIO_EQ_BAND_NOTCH) {
    b0 = 1.0F; b1 = -2.0F * cosine; b2 = 1.0F; a0 = 1.0F + alpha; a1 = b1; a2 = 1.0F - alpha;
  } else if (type == DAW_AUDIO_EQ_BAND_ALLPASS) {
    b0 = 1.0F - alpha; b1 = -2.0F * cosine; b2 = 1.0F + alpha; a0 = b2; a1 = b1; a2 = b0;
  } else if (type == DAW_AUDIO_EQ_BAND_LOWSHELF || type == DAW_AUDIO_EQ_BAND_HIGHSHELF) {
    const float beta = 2.0F * root_amplitude * alpha;
    if (type == DAW_AUDIO_EQ_BAND_LOWSHELF) {
      b0 = amplitude * ((amplitude + 1.0F) - (amplitude - 1.0F) * cosine + beta);
      b1 = 2.0F * amplitude * ((amplitude - 1.0F) - (amplitude + 1.0F) * cosine);
      b2 = amplitude * ((amplitude + 1.0F) - (amplitude - 1.0F) * cosine - beta);
      a0 = (amplitude + 1.0F) + (amplitude - 1.0F) * cosine + beta;
      a1 = -2.0F * ((amplitude - 1.0F) + (amplitude + 1.0F) * cosine);
      a2 = (amplitude + 1.0F) + (amplitude - 1.0F) * cosine - beta;
    } else {
      b0 = amplitude * ((amplitude + 1.0F) + (amplitude - 1.0F) * cosine + beta);
      b1 = -2.0F * amplitude * ((amplitude - 1.0F) + (amplitude + 1.0F) * cosine);
      b2 = amplitude * ((amplitude + 1.0F) + (amplitude - 1.0F) * cosine - beta);
      a0 = (amplitude + 1.0F) - (amplitude - 1.0F) * cosine + beta;
      a1 = 2.0F * ((amplitude - 1.0F) - (amplitude + 1.0F) * cosine);
      a2 = (amplitude + 1.0F) - (amplitude - 1.0F) * cosine - beta;
    }
  } else {
    b0 = 1.0F + alpha * amplitude; b1 = -2.0F * cosine; b2 = 1.0F - alpha * amplitude;
    a0 = 1.0F + alpha / amplitude; a1 = b1; a2 = 1.0F - alpha / amplitude;
  }
  return {.b0 = b0 / a0, .b1 = b1 / a0, .b2 = b2 / a0, .a1 = a1 / a0, .a2 = a2 / a0};
}

namespace {

constexpr float kSmoothingMs = 10.0F;
// A band reads its parameters and redesigns once per this many samples (0.67 ms at 48 kHz, well inside the 10 ms smoothing),
// not every sample: the matched fit costs microseconds and every parameter read is a lookup. Bands take staggered slots so
// the cost is even across samples. A parameter event is the exception: every band reads and redesigns on the event's
// frame, so an event's change starts on its own sample.
constexpr uint32_t kDesignInterval = 32;
constexpr uint32_t kBandsPerCurve = DAW_AUDIO_CORE_EQ_BANDS_PER_CURVE;

bool band_active(const daw_audio_eq_state &eq, uint32_t band) {
  return eq.bands[band].enabled != 0 && (band < kBandsPerCurve || eq.mode == DAW_AUDIO_EQ_MODE_LEFT_RIGHT
    || eq.mode == DAW_AUDIO_EQ_MODE_MID_SIDE);
}

bool band_slot_due(const EqHistory &history, uint32_t band) {
  return (history.design_phase + band * (kDesignInterval / DAW_AUDIO_CORE_EQ_BAND_COUNT)) % kDesignInterval == 0;
}

// The bands a parameter target belongs to, as bits: its own, or none for the two targets the bands share.
uint32_t bands_of_target(uint32_t target) {
  for (uint32_t index = 0; index < DAW_AUDIO_CORE_EQ_BAND_COUNT; ++index) {
    if (target == DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_FREQUENCY_HZ(index) || target == DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_GAIN_DB(index)
      || target == DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_Q(index)) return 1U << index;
  }
  return 0;
}

struct EqEvents {
  // One of this processor's parameter events took effect on this frame (resolve consumed it just now).
  bool any = false;
  uint32_t bands = 0;
};

EqEvents events_on_frame(const Core &core, const GraphRevision::Processor &processor, uint32_t frame) {
  EqEvents events;
  for (uint32_t cursor = core.parameter_event_cursors[processor.control_slot]; cursor > core.event_starts[processor.control_slot]; --cursor) {
    const daw_audio_processor_event &event = core.active_events[cursor - 1];
    if (event.frame_offset != frame) break;
    events.any = true;
    events.bands |= bands_of_target(event.parameter_target);
  }
  return events;
}

// Every value a band reads, with the smoother that follows it. What is not visited here cannot move a band.
template <class Visit>
void visit_band_parameters(
  const Core &core, const GraphRevision::Processor &processor, EqHistory &history, uint32_t index, uint32_t frame, Visit visit) {
  const daw_audio_eq_band_state &band = processor.eq.bands[index];
  visit(history.frequency[index], processor_parameter_value(
    core, processor, DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_FREQUENCY_HZ(index), frame, band.frequency_hz));
  visit(history.q[index], processor_parameter_value(
    core, processor, DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_Q(index), frame, band.q));
  if (dsp::eqBandHasGain(static_cast<dsp::EqBandType>(band.type))) {
    visit(history.gain_db[index], processor_parameter_value(
      core, processor, DAW_AUDIO_PROCESSOR_PARAMETER_EQ_BAND_GAIN_DB(index), frame, band.gain_db));
  }
}

template <class Visit>
void visit_shared_parameters(const Core &core, const GraphRevision::Processor &processor, EqHistory &history, uint32_t frame, Visit visit) {
  visit(history.scale, processor_parameter_value(core, processor, DAW_AUDIO_PROCESSOR_PARAMETER_EQ_SCALE, frame, processor.eq.scale));
  visit(history.output_db, processor_parameter_value(
    core, processor, DAW_AUDIO_PROCESSOR_PARAMETER_EQ_OUTPUT_DB, frame, processor.eq.output_db));
}

// Points the smoothers of `bands`, and of the bands whose slot it is, at this frame's parameter values. The first call snaps
// them instead of gliding from zero.
void aim_eq_smoothers(Core &core, GraphRevision::Processor &processor, EqHistory &history, uint32_t frame, uint32_t bands) {
  const bool first = !history.initialized;
  const auto aim = [first](auto &smoother, float value) { first ? smoother.reset(value) : smoother.setTarget(value); };
  for (uint32_t index = 0; index < DAW_AUDIO_CORE_EQ_BAND_COUNT; ++index) {
    if (!band_active(processor.eq, index) || (!first && (bands >> index & 1U) == 0 && !band_slot_due(history, index))) continue;
    visit_band_parameters(core, processor, history, index, frame, aim);
  }
  visit_shared_parameters(core, processor, history, frame, aim);
  if (first) {
    const double rate = static_cast<double>(core.config.sample_rate_hz);
    for (uint32_t index = 0; index < DAW_AUDIO_CORE_EQ_BAND_COUNT; ++index) {
      history.frequency[index].prepare(rate, kSmoothingMs);
      history.gain_db[index].prepare(rate, kSmoothingMs);
      history.q[index].prepare(rate, kSmoothingMs);
    }
    history.scale.prepare(rate, kSmoothingMs);
    history.output_db.prepare(rate, kSmoothingMs);
    history.initialized = true;
  }
}

struct EqControl {
  // A band has new sections.
  bool redesigned = false;
  // A band's sections do not follow its values yet.
  bool stale = false;
};

// Advances the smoothers one sample and redesigns the sections of every band whose effective values moved. Adaptive Q
// is this device's own law (Live's manual only says Q grows with the amount of boost or cut): Q * (1 + |gain| / 24).
EqControl advance_eq_bands(EqHistory &history, const daw_audio_eq_state &eq, double design_rate, double project_rate, bool event) {
  EqControl control;
  const float scale = history.scale.next();
  for (uint32_t index = 0; index < DAW_AUDIO_CORE_EQ_BAND_COUNT; ++index) {
    if (!band_active(eq, index)) continue;
    const dsp::EqBandType type = static_cast<dsp::EqBandType>(eq.bands[index].type);
    const bool has_gain = dsp::eqBandHasGain(type);
    const float frequency = history.frequency[index].next();
    const float gain = has_gain ? history.gain_db[index].next() * scale : 0.0F;
    const float q = history.q[index].next() * (eq.adaptive_q != 0 && has_gain ? 1.0F + std::fabs(gain) / 24.0F : 1.0F);
    std::array<float, 3> &designed = history.designed[index];
    const bool typed = history.sections[index].count != 0 && history.designed_type[index] == eq.bands[index].type;
    if (typed && designed[0] == frequency && designed[1] == gain && designed[2] == q) continue;
    const bool settled = !history.frequency[index].settling() && !history.gain_db[index].settling() && !history.q[index].settling()
      && !history.scale.settling();
    if (typed && !event && !band_slot_due(history, index) && !settled) {
      control.stale = true;
      continue;
    }
    designed = {frequency, gain, q};
    history.designed_type[index] = eq.bands[index].type;
    history.sections[index] = dsp::designEqBand(type, frequency, design_rate, q, gain, project_rate);
    control.redesigned = true;
  }
  history.design_phase = (history.design_phase + 1) % kDesignInterval;
  return control;
}

// Whether the smoothers stand on the values they would read, so that running the controls again would change nothing.
bool eq_settled(const Core &core, const GraphRevision::Processor &processor, EqHistory &history, uint32_t frame) {
  bool settled = true;
  const auto check = [&settled](const auto &smoother, float value) { settled = settled && smoother.settledAt(value); };
  visit_shared_parameters(core, processor, history, frame, check);
  for (uint32_t index = 0; settled && index < DAW_AUDIO_CORE_EQ_BAND_COUNT; ++index) {
    if (band_active(processor.eq, index)) visit_band_parameters(core, processor, history, index, frame, check);
  }
  return settled;
}

bool two_curves(const daw_audio_eq_state &eq) {
  return eq.mode == DAW_AUDIO_EQ_MODE_LEFT_RIGHT || eq.mode == DAW_AUDIO_EQ_MODE_MID_SIDE;
}

// One filter of the chain both channels run. With two curves a band can have more sections in one channel than in the other.
struct EqStage {
  dsp::BiquadCoefficientsOf<dsp::Stereo> coefficients;
  dsp::Biquad<dsp::Stereo> *filter = nullptr;
  std::array<bool, 2> runs{};
};

struct EqStages {
  std::array<EqStage, kBandsPerCurve * dsp::kEqMaxSections> stages;
  uint32_t count = 0;

  dsp::Stereo process(dsp::Stereo sample) const {
    for (uint32_t index = 0; index < count; ++index) {
      const EqStage &stage = stages[index];
      const dsp::Stereo filtered = stage.filter->process(sample, stage.coefficients);
      for (uint32_t channel = 0; channel < 2; ++channel) if (stage.runs[channel]) sample[channel] = filtered[channel];
    }
    return sample;
  }
};

// Lines up the sections of the active bands. Sections that join a channel, or leave it, are silent.
void line_up_stages(EqHistory &history, const daw_audio_eq_state &eq, EqStages &chain) {
  const std::array<uint32_t, 2> curve_start{0, two_curves(eq) ? kBandsPerCurve : 0};
  chain.count = 0;
  for (uint32_t band = 0; band < kBandsPerCurve; ++band) {
    std::array<const dsp::EqBandSections *, 2> sections;
    std::array<uint32_t, 2> counts;
    for (uint32_t channel = 0; channel < 2; ++channel) {
      const uint32_t index = curve_start[channel] + band;
      sections[channel] = &history.sections[index];
      counts[channel] = band_active(eq, index) ? sections[channel]->count : 0;
      uint32_t &running = history.running[channel][band];
      for (uint32_t section = std::min(running, counts[channel]); section < std::max(running, counts[channel]); ++section) {
        history.filters[band][section].resetChannel(channel);
      }
      running = counts[channel];
    }
    for (uint32_t section = 0; section < std::max(counts[0], counts[1]); ++section) {
      const std::array<bool, 2> runs{section < counts[0], section < counts[1]};
      const dsp::BiquadCoefficients left = runs[0] ? sections[0]->sections[section] : dsp::BiquadCoefficients{};
      const dsp::BiquadCoefficients right = runs[1] ? sections[1]->sections[section] : dsp::BiquadCoefficients{};
      chain.stages[chain.count++] = {
        .coefficients = {.b0{left.b0, right.b0}, .b1{left.b1, right.b1}, .b2{left.b2, right.b2}, .a1{left.a1, right.a1}, .a2{left.a2, right.a2}},
        .filter = &history.filters[band][section],
        .runs = runs,
      };
    }
  }
}

// The sound of the EQ, for the frames [begin, end) of the block over which its sections stay as they are.
void run_eq_frames(
  const Core &core, const GraphRevision::Processor &processor, EqHistory &history, const EqStages &chain,
  const ProcessorBlock &block, uint32_t begin, uint32_t end) {
  const daw_audio_eq_state &eq = processor.eq;
  const bool high_quality = eq.high_quality != 0;
  const bool bypassed = processor.bypassed != 0 || eq.enabled == 0;
  for (uint32_t index = begin; index < end; ++index) {
    const float left = std::isfinite(block.left[index]) ? block.left[index] : 0.0F;
    const float right = std::isfinite(block.right[index]) ? block.right[index] : 0.0F;
    dsp::Stereo sample{left, right};
    if (eq.mode == DAW_AUDIO_EQ_MODE_MONO) sample = dsp::Stereo(0.5 * (static_cast<double>(left) + right));
    if (eq.mode == DAW_AUDIO_EQ_MODE_MID_SIDE) {
      sample = dsp::Stereo{0.5 * (static_cast<double>(left) + right), 0.5 * (static_cast<double>(left) - right)};
    }
    std::array<float, 2> dry{left, right};
    if (high_quality) {
      const auto up = history.oversampler.up(sample);
      const dsp::Stereo first = chain.process(up.first);
      sample = history.oversampler.down(first, chain.process(up.second));
      std::swap(history.dry[history.dry_index], dry);
      history.dry_index = (history.dry_index + 1) % EqHistory::kDryDelay;
    } else {
      sample = chain.process(sample);
    }
    if (eq.mode == DAW_AUDIO_EQ_MODE_MID_SIDE) sample = dsp::Stereo{sample[0] + sample[1], sample[0] - sample[1]};
    advance_bypass(core, history.bypass, bypassed);
    const auto finish = [&](double processed, float aligned_dry) {
      const float wet = dsp::flushDenormal(static_cast<float>(processed * history.output_gain));
      return bypass_mix(std::isfinite(wet) ? wet : 0.0F, aligned_dry, history.bypass);
    };
    block.left[index] = finish(sample[0], dry[0]);
    block.right[index] = finish(sample[1], dry[1]);
  }
}

}  // namespace

void render_eq_block(Core &core, GraphRevision::Processor &processor, const ProcessorBlock &block) {
  EqHistory &history = core.eq_histories[processor.history_slot];
  const daw_audio_eq_state &eq = processor.eq;
  const double project_rate = static_cast<double>(core.config.sample_rate_hz);
  const double design_rate = project_rate * (eq.high_quality != 0 ? 2.0 : 1.0);
  EqStages chain;
  bool all_read = false;
  for (uint32_t index = 0; index < block.frames;) {
    const uint32_t frame = block.frame + index;
    resolve_processor_parameter_frame(core, processor, frame);
    const EqEvents events = events_on_frame(core, processor, frame);
    // The first event of a block has every band read what may have changed before the block. After it only events bring a new
    // value, unless one differs from frame to frame.
    aim_eq_smoothers(core, processor, history, frame, events.any && !all_read ? ~0U : events.bands);
    all_read = (all_read || events.any) && !core.parameter_resolve_due[processor.control_slot];
    const EqControl control = advance_eq_bands(history, eq, design_rate, project_rate, events.any);
    if (index == 0 || control.redesigned) line_up_stages(history, eq, chain);
    const float output_db = history.output_db.next();
    if (output_db != history.output_gain_db) {
      history.output_gain_db = output_db;
      history.output_gain = std::pow(10.0F, output_db / 20.0F);
    }
    const bool settled = !control.stale && processor_parameters_settled(core, processor) && eq_settled(core, processor, history, frame);
    const uint32_t end = settled ? block.frames : index + 1;
    run_eq_frames(core, processor, history, chain, block, index, end);
    history.design_phase = (history.design_phase + (end - index - 1)) % kDesignInterval;
    index = end;
  }
}

void rest_eq_processor(Core &core, GraphRevision::Processor &processor, uint32_t, uint32_t frames) {
  EqHistory &history = core.eq_histories[processor.history_slot];
  history.design_phase = (history.design_phase + frames) % kDesignInterval;
}

bool eq_at_rest(const Core &core, const GraphRevision::Processor &processor) {
  const EqHistory &history = core.eq_histories[processor.history_slot];
  const daw_audio_eq_state &eq = processor.eq;
  if (history.scale.settling() || history.output_db.settling()) return false;
  if (eq.high_quality != 0 && !history.oversampler.silent()) return false;
  for (uint32_t channel = 0; channel < 2; ++channel) {
    for (uint32_t band = 0; band < kBandsPerCurve; ++band) {
      const uint32_t index = (two_curves(eq) ? channel : 0U) * kBandsPerCurve + band;
      if (!band_active(eq, index)) continue;
      if (history.frequency[index].settling() || history.gain_db[index].settling() || history.q[index].settling()) return false;
      for (uint32_t section = 0; section < history.sections[index].count; ++section) {
        if (!history.filters[band][section].silent()) return false;
      }
    }
  }
  return true;
}
}  // namespace daw::audio_core_internal
