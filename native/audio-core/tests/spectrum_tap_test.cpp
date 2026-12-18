// The spectrum tap: the output stage planes of the one node the host selects, through the public C API. One ctest per
// group (argv[1]).
#include "daw/audio_core.h"

#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string_view>
#include <vector>

namespace {

constexpr uint32_t kBlock = 64;
constexpr uint32_t kRate = 48000;
constexpr uint64_t kMaster = 100;
int failures = 0;

void check(bool ok, const char *what, double actual = 0.0, double expected = 0.0) {
  if (ok) return;
  ++failures;
  std::fprintf(stderr, "FAIL: %s (actual %.6f, expected %.6f)\n", what, actual, expected);
}

void expect_ok(daw_audio_core_result result, const char *what) {
  check(result == DAW_AUDIO_CORE_OK, what, result, DAW_AUDIO_CORE_OK);
}

// Tracks fed from one input bus each into a master; every input is a distinct ramp so a plane identifies its source.
struct Rig {
  daw_audio_core_handle core = 0;
  uint32_t revision = 0;
  std::array<std::vector<float>, 2> output{std::vector<float>(kBlock), std::vector<float>(kBlock)};

  Rig() {
    const daw_audio_core_config config{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .max_frames_per_block = kBlock, .max_channels = 2,
      .max_assets = 1, .sample_rate_hz = kRate};
    expect_ok(daw_audio_core_create(&config, &core), "create");
  }
  ~Rig() { daw_audio_core_destroy(core); }
  Rig(const Rig &) = delete;
  Rig &operator=(const Rig &) = delete;

  void publish(const std::vector<uint64_t> &tracks) {
    std::vector<daw_audio_graph_node_descriptor> nodes;
    std::vector<daw_audio_graph_edge_descriptor> edges;
    uint32_t bus = 0;
    for (const uint64_t id : tracks) {
      nodes.push_back({.id = id, .kind = DAW_AUDIO_GRAPH_NODE_SOURCE, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
        .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = bus++, .mixer = {.instance_id = 1000 + id, .gain = 1.0F}});
      edges.push_back({.id = id, .from_node_id = id, .to_node_id = kMaster, .gain = 1.0F, .tap = DAW_AUDIO_GRAPH_EDGE_POST_FADER});
    }
    nodes.push_back({.id = kMaster, .kind = DAW_AUDIO_GRAPH_NODE_MASTER, .input_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO,
      .output_layout = DAW_AUDIO_GRAPH_LAYOUT_STEREO, .input_bus = DAW_AUDIO_GRAPH_INPUT_BUS_DISCONNECTED});
    ++revision;
    const daw_audio_graph_prepare_request request{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .graph_revision = revision,
      .node_count = static_cast<uint32_t>(nodes.size()), .edge_count = static_cast<uint32_t>(edges.size()),
      .nodes = nodes.data(), .edges = edges.data()};
    expect_ok(daw_audio_core_prepare_graph(core, &request), "prepare");
    expect_ok(daw_audio_core_publish(core, revision), "publish");
    const daw_audio_transport_state transport{.epoch = 1, .running = 1};
    expect_ok(daw_audio_core_set_transport(core, &transport), "transport");
  }

  // The ramp bus n carries: distinct per bus, never zero.
  static float input(uint32_t bus, uint32_t frame) { return 0.01F * static_cast<float>(bus + 1) + 0.001F * static_cast<float>(frame); }

  void run(uint32_t buses, uint32_t blocks) {
    std::vector<std::vector<float>> data(buses, std::vector<float>(kBlock));
    std::vector<const float *> inputs;
    for (uint32_t bus = 0; bus < buses; ++bus) {
      for (uint32_t frame = 0; frame < kBlock; ++frame) data[bus][frame] = input(bus, frame);
      inputs.push_back(data[bus].data());
      inputs.push_back(data[bus].data());
    }
    float *outputs[]{output[0].data(), output[1].data()};
    const daw_audio_core_process_block block{.abi_version = DAW_AUDIO_CORE_ABI_VERSION, .frame_count = kBlock, .channel_count = 2,
      .input_bus_count = buses, .inputs = inputs.data(), .outputs = outputs, .graph_revision = revision};
    for (uint32_t index = 0; index < blocks; ++index) expect_ok(daw_audio_core_process(core, &block), "process");
  }

  const daw_audio_spectrum_tap_block &tap() const { return *daw_audio_core_spectrum_tap(core); }
};

bool plane_is_ramp(const float *plane, uint32_t bus) {
  for (uint32_t frame = 0; frame < kBlock; ++frame) {
    const float expected = Rig::input(bus, frame);
    if (std::memcmp(&plane[frame], &expected, sizeof(float)) != 0) return false;
  }
  return true;
}

// A selected track's block carries that track's output samples exactly, for both channels, and the block's own fields.
void track() {
  Rig rig;
  rig.publish({1, 2});
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 2), "select");
  rig.run(2, 4);
  const auto &tap = rig.tap();
  check(tap.node_id == 2 && tap.frame_count == kBlock && tap.sample_rate_hz == kRate, "the block names the node, length and rate",
    static_cast<double>(tap.node_id), 2.0);
  check(tap.planes[0] != nullptr && tap.planes[1] != nullptr, "both planes are set");
  if (tap.planes[0] == nullptr || tap.planes[1] == nullptr) return;
  check(plane_is_ramp(tap.planes[0], 1) && plane_is_ramp(tap.planes[1], 1), "the planes are the selected track's samples");
}

// The master's block is what the host receives.
void master() {
  Rig rig;
  rig.publish({1, 2});
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, kMaster), "select the master");
  rig.run(2, 4);
  const auto &tap = rig.tap();
  check(tap.node_id == kMaster, "the block names the master", static_cast<double>(tap.node_id), kMaster);
  if (tap.planes[0] == nullptr || tap.planes[1] == nullptr) return check(false, "both planes are set");
  check(std::memcmp(tap.planes[0], rig.output[0].data(), kBlock * sizeof(float)) == 0
      && std::memcmp(tap.planes[1], rig.output[1].data(), kBlock * sizeof(float)) == 0,
    "the master's planes equal the process output");
}

// Nothing is reported until a node is selected; an unknown node, a cleared selection and a removed node report node 0.
void selection() {
  Rig rig;
  rig.publish({1, 2});
  rig.run(2, 2);
  check(rig.tap().node_id == 0 && rig.tap().frame_count == 0 && rig.tap().planes[0] == nullptr, "no selection, an empty block");
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 1), "select");
  rig.run(2, 2);
  check(rig.tap().node_id == 1, "selected", static_cast<double>(rig.tap().node_id), 1.0);
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 99), "select a node the graph does not hold");
  rig.run(2, 2);
  check(rig.tap().node_id == 0 && rig.tap().planes[0] == nullptr, "an unknown node leaves the block empty");
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 2), "select again");
  rig.run(2, 2);
  check(rig.tap().node_id == 2, "selecting again reports again", static_cast<double>(rig.tap().node_id), 2.0);
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 0), "clear");
  rig.run(2, 2);
  check(rig.tap().node_id == 0 && rig.tap().planes[0] == nullptr, "clearing empties the block");
  check(daw_audio_core_set_spectrum_tap_node(0, 1) == DAW_AUDIO_CORE_INVALID_ARGUMENT, "a null core is rejected");
  check(daw_audio_core_spectrum_tap(0) == nullptr, "a null core has no block");
}

// The selection is by id and survives a new revision; a node removed by a revision is a ghost while it fades and is never reported.
void revisions() {
  Rig rig;
  rig.publish({1, 2});
  expect_ok(daw_audio_core_set_spectrum_tap_node(rig.core, 2), "select");
  rig.run(2, 2);
  rig.publish({1, 2});
  rig.run(2, 2);
  check(rig.tap().node_id == 2, "the selection survives a revision", static_cast<double>(rig.tap().node_id), 2.0);
  rig.publish({1});
  rig.run(1, 1);
  check(rig.tap().node_id == 0 && rig.tap().planes[0] == nullptr, "a fading ghost is not reported", static_cast<double>(rig.tap().node_id), 0.0);
  rig.run(1, 16);
  check(rig.tap().node_id == 0, "a removed node stays unreported", static_cast<double>(rig.tap().node_id), 0.0);
  rig.publish({1, 2});
  rig.run(2, 2);
  check(rig.tap().node_id == 2, "the id reports again once the node is back", static_cast<double>(rig.tap().node_id), 2.0);
}

}  // namespace

int main(int argc, char **argv) {
  const std::string_view group = argc > 1 ? argv[1] : "";
  if (group == "track") track();
  else if (group == "master") master();
  else if (group == "selection") selection();
  else if (group == "revisions") revisions();
  else {
    std::fprintf(stderr, "unknown group\n");
    return 2;
  }
  return failures == 0 ? 0 : 1;
}
