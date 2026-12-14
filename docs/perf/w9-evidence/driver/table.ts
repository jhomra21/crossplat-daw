const names = Bun.argv.slice(2)
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]! }
for (const n of names) {
  const d = "/tmp/w9/out/" + n
  const o = await Bun.file(d + "/open.json").json()
  const series = await Bun.file(d + "/series.json").json().catch(() => [])
  const pid = o.rendererPid
  const open = o.footprints.find((x: any) => x.pid === pid)?.footprintMb
  const vals = series.map((x: any) => x.renderers.find((r: any) => r[0] === pid)?.[1]).filter((v: any) => v !== undefined)
  const gpu = series.map((x: any) => x.gpu)
  const late = vals.slice(2)
  console.log(n.padEnd(18), "open", open?.toFixed(0), "series", vals.join(","), "median(t30-60)", med(late), "delta", (med(late) - open).toFixed(0), "| gpu open", o.footprints.find((x: any) => x.type === "gpu-process")?.footprintMb, "series", gpu.join(","))
}
