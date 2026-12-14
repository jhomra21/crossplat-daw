const names = Bun.argv.slice(2)
const mb = (n: number) => (n / 1048576).toFixed(1)
const cat = (t: string) => Object.fromEntries(t.split("\n").flatMap((l) => { const m = /^\s*([\d.]+) (KB|MB|B|GB)\s+[\d.]+ \w+\s+[\d.]+ \w+\s+\d+\s+(.+)$/.exec(l); return m ? [[m[3], Number(m[1]) * ({ B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 } as any)[m[2]!]]] : [] }))
for (const n of names) {
  const o = await Bun.file("/tmp/w9/out/" + n + "/open.json").json(), p = await Bun.file("/tmp/w9/out/" + n + "/playing.json").json()
  const dump = (j: any) => { const e = j.dumps.filter((d: any) => d.pid === j.rendererPid); return { privateFootprintBytes: e.find((d: any) => d.privateFootprintBytes)?.privateFootprintBytes, allocators: Object.assign({}, ...e.map((d: any) => d.allocators)) } }
  const od = dump(o), pd = dump(p)
  console.log("=====", n, "pid", o.rendererPid, p.rendererPid, "dump private MB", mb(od?.privateFootprintBytes ?? 0), "->", mb(pd?.privateFootprintBytes ?? 0))
  const fo = cat(o.footprintFull), fp = cat(p.footprintFull)
  console.log("footprint total", fo.TOTAL, "->", fp.TOTAL, "|", ["App-Specific Tag 16", "App-Specific Tag 14", "Untagged", "page table"].map((k) => k.replace("App-Specific ", "") + " " + (fo[k] ?? 0).toFixed(0) + "->" + (fp[k] ?? 0).toFixed(0)).join(", "))
  const rows = Object.keys({ ...od?.allocators, ...pd?.allocators }).map((k) => [k, od?.allocators[k] ?? 0, pd?.allocators[k] ?? 0] as const).filter(([, a, b]) => Math.abs(b - a) > 1.5e6 && k_depth(k0(a, b)) )
  function k0(a: any, b: any) { return 1 }
  function k_depth(_: number) { return true }
  for (const [k, a, b] of rows.sort((x, y) => Math.abs(y[2] - y[1]) - Math.abs(x[2] - x[1])).slice(0, 14)) console.log("  ", k.padEnd(48), mb(a).padStart(7), "->", mb(b).padStart(7), (((b - a) / 1048576) >= 0 ? "+" : "") + mb(b - a))
  const g = (j: any) => j.footprints.find((x: any) => x.type === "gpu-process")?.footprintMb
  console.log("   gpu process", g(o), "->", g(p), "| worklet", JSON.stringify(p.worklet))
  console.log("   dom", JSON.stringify(o.dom), "->", JSON.stringify(p.dom), "| canvases", JSON.stringify(o.page.canvases), o.page.canvasBytes, "->", p.page.canvasBytes)
}
