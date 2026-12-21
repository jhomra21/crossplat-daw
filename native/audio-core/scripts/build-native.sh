#!/bin/sh
set -eu

if ! command -v cmake >/dev/null 2>&1; then
  echo "cmake is required for the audio-core native build. Install CMake 3.20 or newer and rerun." >&2
  exit 127
fi

# Windows builds with clang and Ninja (the core uses GCC/Clang extensions); the preset shares the macOS build directory.
if [ "${OS:-}" = "Windows_NT" ]; then
  PATH="/c/Program Files/LLVM/bin:$PATH"
  cmake -S native --preset audio-core-debug-windows -DBUILD_TESTING=ON
else
  cmake -S native -B native/build/audio-core-debug -DDAW_BUILD_PLUGIN_HOST=OFF -DBUILD_TESTING=ON
fi
cmake --build native/build/audio-core-debug --parallel "$(bun tools/jobs.ts)"
