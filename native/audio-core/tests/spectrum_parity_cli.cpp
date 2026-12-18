// The native side of the spectrum's native/wasm parity test (spectrum-wasm-parity.test.ts): a core renders one track from
// stdin samples, and the SpectrumPoller the browser worklet drives analyses it. stdin: u32 block size, u32 frames, u32
// butterflies per quantum, then the left plane and the right plane as float32. stdout: the levels of every completed analysis.
#include "daw/audio_core.h"
#include "daw/spectrum_poller.h"

#include <array>
#include <cstdint>
#include <cstdio>
#include <vector>

namespace {

constexpr uint32_t kQuantum = 128;
constexpr uint32_t kRate = 48000;
constexpr uint64_t kTrack = 1;
constexpr uint64_t kMaster = 100;

bool read_all(void *destination, size_t bytes) { return std::fread(destination, 1, bytes, stdin) == bytes; }

}  // namespace

int main() {
  std::array<uint32_t, 3> header{};
  if (!read_all(header.data(), sizeof(header))) return 1;
  const auto [block_size, frames, butterflies] = header;
  std::array<std::vector<float>, 2> input{std::vector<float>(frames), std::vector<float>(frames)};
  if (!read_all(input[0].data(), frames * sizeof(float)) || !read_all(input[1].data(), frames * sizeof(float))) return 1;

  const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = kQuantum, .max_channels = 2,
    .max_assets = 1, .sample_rate_hz = kRate};
  daw_audio_core_handle core = 0;
  if (daw_audio_core_create(&config, &core) != DAW_AUDIO_CORE_OK) return 2;
  const std::array<daw_audio_graph_node_descriptor, 2> nodes{{
    {.id = kTrack, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = 0, .mixer = {.instance_id = 1000, .gain = 1.0F}},
    {.id = kMaster, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = DAW_AUDIO_GRAPH_INPUT_BUS_DISCONNECTED},
  }};
  const std::array<daw_audio_graph_edge_descriptor, 1> edges{{
    {.id = kTrack, .from_node_id = kTrack, .to_node_id = kMaster, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER},
  }};
  const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = 1,
    .node_count = 2, .edge_count = 1, .nodes = nodes.data(), .edges = edges.data()};
  const daw_audio_transport_state transport{.epoch = 1, .running = 1};
  if (daw_audio_core_prepare_graph(core, &request) != DAW_AUDIO_CORE_OK || daw_audio_core_publish(core, 1) != DAW_AUDIO_CORE_OK
    || daw_audio_core_set_transport(core, &transport) != DAW_AUDIO_CORE_OK
    || daw_audio_core_set_spectrum_tap_node(core, kTrack) != DAW_AUDIO_CORE_OK) return 2;

  daw::audio_core::SpectrumPoller poller;
  if (!poller.Select(kTrack, block_size, daw::audio_core::SpectrumChannel::kBoth)) return 2;
  const daw_audio_spectrum_tap_block *tap = daw_audio_core_spectrum_tap(core);
  std::array<std::vector<float>, 2> output{std::vector<float>(kQuantum), std::vector<float>(kQuantum)};
  float *outputs[]{output[0].data(), output[1].data()};
  std::vector<float> levels(block_size / 2U);

  for (uint32_t start = 0; start + kQuantum <= frames; start += kQuantum) {
    const float *inputs[]{input[0].data() + start, input[1].data() + start};
    const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = kQuantum, .channel_count = 2,
      .input_bus_count = 1, .inputs = inputs, .outputs = outputs, .graph_revision = 1};
    if (daw_audio_core_process(core, &block) != DAW_AUDIO_CORE_OK) return 3;
    if (!poller.Poll(*tap, butterflies)) continue;
    for (uint32_t bin = 0; bin < levels.size(); ++bin) levels[bin] = poller.Meter().Level(bin);
    if (std::fwrite(levels.data(), sizeof(float), levels.size(), stdout) != levels.size()) return 4;
  }
  daw_audio_core_destroy(core);
  return 0;
}
