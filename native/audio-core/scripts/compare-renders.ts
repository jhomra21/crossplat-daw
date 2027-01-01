// Renders tests/render_equality.cpp with the core of another commit and with the working tree, and compares bit for bit.
// usage: bun native/audio-core/scripts/compare-renders.ts <commit> [--wasm] [--with <source tree>] [effect ...]
//   --wasm   both sides through Emscripten with the production flags, run in Node
//   --with   compares that tree (a directory holding native/audio-core) instead of the working tree
import { $ } from 'bun'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '../../..')
const args = Bun.argv.slice(2)
const base = args.shift()

if (!base) throw new Error('Name the commit to compare with.')

const wasm = args.includes('--wasm')
const withAt = args.indexOf('--with')
const tree = withAt < 0 ? root : args[withAt + 1]

if (!tree) throw new Error('--with needs a directory.')

const effects = args.filter((arg, index) => arg !== '--wasm' && (withAt < 0 || (index !== withAt && index !== withAt + 1)))

const work = await mkdtemp(join(tmpdir(), 'compare-renders-'))

const build = async (name: string, source: string) => {
  const core = join(source, 'native/audio-core')
  // Both sides run the working tree's cases: only the core under them differs.

  if (source !== root) await $`cp ${join(root, 'native/audio-core/tests/render_equality.cpp')} ${join(root, 'native/audio-core/tests/dsp_harness_rig.h')} ${join(core, 'tests')}`
  const files = (await Array.fromAsync(new Bun.Glob('*.cpp').scan(join(core, 'src')))).filter((file) => file !== 'wasm_entry.cpp')

  const [compiler, flags, program] = wasm
    ? ['em++', ['-O3', '-flto', '-msimd128'], join(work, `${name}.cjs`)]
    : ['clang++', ['-O2', '-DDAW_AUDIO_CORE_ENABLE_NATIVE_GRAPH_HOOKS=1'], join(work, name)]

  const link = wasm ? ['-sENVIRONMENT=node', '-sNODERAWFS=1', '-sINITIAL_MEMORY=536870912', '-sSTACK_SIZE=8388608', '-sEXIT_RUNTIME=1'] : []
  const inputs = [join(core, 'tests/render_equality.cpp'), ...files.map((file) => join(core, 'src', file))]
  const objects = inputs.map((_, index) => join(work, `${name}-${index}.o`))
  // Six compilers at a time leave the machine usable.
  await Promise.all(Array.from({ length: 6 }, async (_, lane) => {
    for (let index = lane; index < inputs.length; index += 6) {
      await $`${compiler} -std=c++20 ${flags} -fno-exceptions -fno-rtti -I${join(core, 'include')} -I${join(core, 'generated')} -c ${inputs[index]} -o ${objects[index]}`
    }
  }))
  await $`${compiler} ${flags} ${link} ${objects} -o ${program}`

  return wasm ? ['node', program] : [program]
}

try {
  await $`git -C ${root} archive ${base} native/audio-core | tar -x -C ${work}`
  const before = await build('before', work)
  const after = await build('after', tree)
  const lines = async (run: string[]) => (await $`${run} ${effects}`.text()).trim().split('\n')
  const [old, now] = await Promise.all([lines(before), lines(after)])
  const changed = now.filter((line, index) => line !== old[index]).map((line) => line.slice(17))
  console.log(`${now.length} cases, ${changed.length} differ`)

  if (old.length !== now.length) throw new Error('The two sides ran different cases.')

  for (const name of changed.slice(0, 20)) {
    const files = [join(work, 'old.f32'), join(work, 'new.f32')]
    await $`${before} --dump ${name} ${files[0]}`
    await $`${after} --dump ${name} ${files[1]}`
    const [was, is] = await Promise.all(files.map(async (file) => new Float32Array(await Bun.file(file).arrayBuffer())))
    const first = is.findIndex((sample, index) => !Object.is(sample, was[index]))
    console.log(first < 0 ? `${name}: same samples, another level or answer` : `${name}: from frame ${first >> 1} on, ${was[first]} became ${is[first]}`)
  }

  if (changed.length > 20) console.log(`and ${changed.length - 20} more`)
  process.exitCode = changed.length === 0 ? 0 : 1
} finally {
  await rm(work, { recursive: true, force: true })
}
