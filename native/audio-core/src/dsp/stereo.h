#pragma once

#include "numeric_safety.h"

#include <cstdint>

namespace daw::audio_core::dsp {

// A left and a right sample that go through the same arithmetic side by side, in one vector register where there is one.
// The compiler treats an expression of them as it treats one of doubles, down to where it fuses a product into a sum, so
// each channel gets the bits it would get alone. Stereo(x) is x in both channels, Stereo{l, r} one value for each.
using Stereo = double __attribute__((ext_vector_type(2)));
using StereoFloat = float __attribute__((ext_vector_type(2)));

inline Stereo flushDenormal(Stereo value) {
  return __builtin_elementwise_abs(value) < Stereo(denormalFloor<double>()) ? Stereo(0.0) : value;
}
inline StereoFloat flushDenormal(StereoFloat value) {
  return __builtin_elementwise_abs(value) < StereoFloat(denormalFloor<float>()) ? StereoFloat(0.0F) : value;
}

inline bool isSilent(Stereo value) { return isSilent(value[0]) && isSilent(value[1]); }
inline bool isSilent(StereoFloat value) { return isSilent(value[0]) && isSilent(value[1]); }

// Resets only the channels of `block` in which a value is not finite.
template <class Block>
inline void finiteOrReset(Block &block, Stereo &first, Stereo &second) {
  const auto finite = (first - first == Stereo(0.0)) & (second - second == Stereo(0.0));
  if ((finite[0] & finite[1]) != 0) return;
  for (uint32_t channel = 0; channel < 2; ++channel) {
    if (finite[channel] != 0) continue;
    block.resetChannel(channel);
    first[channel] = 0.0;
    second[channel] = 0.0;
  }
}

template <class Block>
inline Stereo finiteOrReset(Block &block, Stereo value) {
  finiteOrReset(block, value, value);
  return value;
}

}  // namespace daw::audio_core::dsp
