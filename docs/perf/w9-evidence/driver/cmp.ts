// usage: cmp.ts run label1 label2 ... prints selected allocator sizes (MB) per snapshot for the page renderer
const [run, ...labels] = Bun.argv.slice(2)
const keys = ["cc/tile_memory", "canvas", "partition_alloc", "partition_alloc/partitions/array_buffer", "malloc", "v8", "v8/main", "blink_gc", "shared_memory", "gpu", "gpu/transfer_buffer_memory", "skia", "web_cache"]
const mb = (n: number) => (n / 1048576).toFixed(1).padStart(6)
console.log("".padEnd(42), labels.map((l) => l.padStart(7)).join(""))
const snaps = await Promise.all(labels.map((l) => Bun.file("/tmp/w9/out/" + run + "/" + l + ".json").json()))
const alloc = snaps.map((j: any) => Object.assign({}, ...j.dumps.filter((d: any) => d.pid === j.rendererPid).map((d: any) => d.allocators)))
const priv = snaps.map((j: any) => j.dumps.filter((d: any) => d.pid === j.rendererPid).find((d: any) => d.privateFootprintBytes)?.privateFootprintBytes ?? 0)
console.log("dump private_footprint".padEnd(42), priv.map(mb).join(" "))
console.log("footprint -p tree".padEnd(42), snaps.map((j: any) => (j.footprints.find((x: any) => x.pid === j.rendererPid)?.footprintMb ?? 0).toFixed(0).padStart(6)).join(" "))
for (const k of keys) console.log(k.padEnd(42), alloc.map((a: any) => mb(a[k] ?? 0)).join(" "))
