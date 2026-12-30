// A prepared start: while the transport is stopped the host renders the first frames of the song ahead, throws the output away
// and lets Play go on from there. One ctest per group (argv[1]). The ways it could go wrong, and the group that holds each:
//   boundaries  the frames rendered ahead are no multiple of the block, so every later block starts elsewhere in the song than
//               after a plain Play: an effect whose sound depends on where a block starts would sound different
#include "dsp_harness_rig.h"

#include <algorithm>
#include <cstdio>
#include <cstring>

namespace {

using namespace harness;

constexpr uint32_t kRate = 48000;
constexpr uint32_t kBlock = 128;
// The delay compensation of the 30-track test project.
constexpr uint32_t kAhead = 2339;

void run_transport(daw_audio_core_handle core) {
  const daw_audio_transport_state running{.epoch = 1, .running = 1, .frame = 0, .tempo_bpm = 120.0};
  if (daw_audio_core_set_transport(core, &running) != DAW_AUDIO_CORE_OK) std::abort();
}

// Renders `input` in blocks of kBlock after a first block of `first` frames.
Planar render_from(Rig &rig, const std::vector<float> &input, uint32_t first) {
  Planar out{std::vector<float>(input.size()), std::vector<float>(input.size())};
  size_t position = 0;
  uint32_t count = first;
  while (position < input.size()) {
    count = static_cast<uint32_t>(std::min<size_t>(count, input.size() - position));
    rig.process(input.data() + position, input.data() + position, count, {}, out.left.data() + position, out.right.data() + position);
    position += count;
    count = kBlock;
  }
  return out;
}

double difference(const Planar &a, const Planar &b) {
  double worst = 0.0;
  for (size_t n = 0; n < a.left.size(); ++n) {
    worst = std::max({worst, std::fabs(static_cast<double>(a.left[n]) - b.left[n]), std::fabs(static_cast<double>(a.right[n]) - b.right[n])});
  }
  return worst;
}

void boundaries() {
  for (const HarnessEffectState &effect : kHarnessEffectStates) {
    Rig plain(effect, kRate);
    Rig ahead(effect, kRate);
    run_transport(plain.core());
    run_transport(ahead.core());
    const std::vector<float> input = noise(1, 0.25, kRate);
    const double worst = difference(render_from(plain, input, kBlock), render_from(ahead, input, kAhead % kBlock));
    char label[160];
    std::snprintf(label, sizeof(label), "%s: the same sound wherever its blocks start (max abs)", effect.name);
    expect(worst == 0.0, label, worst);
  }
}

}  // namespace

int main(int argc, char **argv) {
  const char *group = argc > 1 ? argv[1] : "";
  if (std::strcmp(group, "boundaries") == 0) boundaries();
  else return 2;
  return failures == 0 ? 0 : 1;
}
