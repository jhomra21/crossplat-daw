// A prepared start: while the transport is stopped the host renders the first frames of the song ahead, throws the output away
// and lets Play go on from there. One ctest per group (argv[1]). The ways it could go wrong, and the group that holds each:
//   boundaries  the frames rendered ahead are no multiple of the block, so every later block starts elsewhere in the song than
//               after a plain Play: an effect whose sound depends on where a block starts would sound different
//   beside      the start and the core that goes on standing beside it are not kept apart: a line, a filter, an LFO's phase of one
//               is heard in the other
#include "../src/audio_core_internal.h"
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

// Renders the start of the song beside a core that stands and hears a live input, a block of each in turn. Both must sound as they
// do alone.
void beside() {
  uint32_t apart = 0;
  for (const HarnessEffectState &effect : kHarnessEffectStates) {
    const std::vector<float> live = noise(2, 0.25, kAhead + kRate / 2);
    const std::vector<float> song = noise(3, 0.25, kAhead + kRate);
    const auto stood = [&](Rig &rig) {
      render_from(rig, noise(4, 0.25, kRate / 2), kBlock);
      render_from(rig, std::vector<float>(kRate / 20), kBlock);
    };
    Rig standing(effect, kRate);
    stood(standing);
    const Planar standing_alone = render_from(standing, live, kBlock);
    Rig playing(effect, kRate);
    stood(playing);
    run_transport(playing.core());
    const Planar playing_alone = render_from(playing, song, kBlock);

    Rig rig(effect, kRate);
    stood(rig);
    Core &core = *to_core(rig.core());
    if (!save_start_state(core, 0, kAhead)) std::abort();
    swap_start_state(core, 0);
    run_transport(rig.core());
    swap_start_state(core, 0);
    Planar standing_beside{std::vector<float>(live.size()), std::vector<float>(live.size())};
    Planar playing_beside{std::vector<float>(song.size()), std::vector<float>(song.size())};
    const auto block = [&](const std::vector<float> &input, Planar &out, size_t at, size_t end) {
      const auto count = static_cast<uint32_t>(std::min<size_t>(kBlock, end - at));
      rig.process(input.data() + at, input.data() + at, count, {}, out.left.data() + at, out.right.data() + at);
      return at + count;
    };
    size_t stands = 0;
    size_t plays = 0;
    while (plays < kAhead) {
      stands = block(live, standing_beside, stands, live.size());
      swap_start_state(core, 0);
      plays = block(song, playing_beside, plays, kAhead);
      swap_start_state(core, 0);
    }
    const size_t compared = stands;
    swap_start_state(core, 0);
    core.start_states[0].held = false;
    while (plays < song.size()) plays = block(song, playing_beside, plays, song.size());

    Planar head = standing_alone;
    head.left.resize(compared);
    head.right.resize(compared);
    if (difference(head, playing_beside) != 0.0) ++apart;
    char label[160];
    const double stand = difference(head, standing_beside);
    std::snprintf(label, sizeof(label), "%s: stands as it does with no start beside it (max abs)", effect.name);
    expect(stand == 0.0, label, stand);
    const double play = difference(playing_alone, playing_beside);
    std::snprintf(label, sizeof(label), "%s: the start sounds as it does alone (max abs)", effect.name);
    expect(play == 0.0, label, play);
  }
  expect(apart == kHarnessEffectStates.size(), "effects whose two sides sound different", apart);
}

}  // namespace

int main(int argc, char **argv) {
  const char *group = argc > 1 ? argv[1] : "";
  if (std::strcmp(group, "boundaries") == 0) boundaries();
  else if (std::strcmp(group, "beside") == 0) beside();
  else return 2;
  return failures == 0 ? 0 : 1;
}
