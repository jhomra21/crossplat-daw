const sz = (t: string) => { const m = /^([\d.]+)([BKMG]?)$/.exec(t)!; return Number(m[1]) * ({ "": 1, B: 1, K: 1024, M: 1048576, G: 1073741824 } as any)[m[2]!] }
const re = /^(.+?)\s+([0-9a-f]+)-([0-9a-f]+)\s+\[\s*([\d.]+[BKMG]?)\s+([\d.]+[BKMG]?)\s+([\d.]+[BKMG]?)\s+([\d.]+[BKMG]?)\]/
const parse = async (file: string) => (await Bun.file(file).text()).split("\n").flatMap((l) => { const m = re.exec(l); return m ? [{ type: m[1]!.trim(), start: m[2]!, v: sz(m[4]!), r: sz(m[5]!), d: sz(m[6]!), s: sz(m[7]!) }] : [] })
const mb = (n: number) => (n / 1048576).toFixed(1)
for (const run of Bun.argv.slice(2)) {
  const o = await parse("/tmp/w9/out/" + run + "/open.vmmap-v.txt"), p = await parse("/tmp/w9/out/" + run + "/playing.vmmap-v.txt")
  const agg = (rows: any[]) => { const m = new Map<string, any>(); for (const r of rows) { const e = m.get(r.type) ?? { d: 0, s: 0, n: 0 }; e.d += r.d; e.s += r.s; e.n++; m.set(r.type, e) } return m }
  const a = agg(o), b = agg(p)
  console.log("==", run, "rows", o.length, p.length)
  for (const k of new Set([...a.keys(), ...b.keys()])) { const x = a.get(k), y = b.get(k); const dd = (y?.d ?? 0) + (y?.s ?? 0) - (x?.d ?? 0) - (x?.s ?? 0); if (Math.abs(dd) > 3e6 || (y?.d ?? 0) > 30e6) console.log("  ", k.padEnd(24), "dirty", mb(x?.d ?? 0), "->", mb(y?.d ?? 0), " swap", mb(x?.s ?? 0), "->", mb(y?.s ?? 0), " regions", x?.n, "->", y?.n) }
  const pk = new Map(p.map((r) => [r.start + r.type, r])), ok = new Map(o.map((r) => [r.start + r.type, r]))
  const grown = p.map((r) => ({ r, before: ok.get(r.start + r.type) })).filter(({ r, before }) => r.d + r.s - ((before?.d ?? 0) + (before?.s ?? 0)) > 6e6).sort((x, y) => (y.r.d + y.r.s) - (x.r.d + x.r.s)).slice(0, 12)
  console.log("  regions whose dirty+swap grew >6MB:")
  for (const { r, before } of grown) console.log("    ", r.type.padEnd(22), r.start, "V", mb(r.v), "D+S", mb((before?.d ?? 0) + (before?.s ?? 0)), "->", mb(r.d + r.s))
  const newer = p.filter((r) => !ok.has(r.start + r.type) && r.d + r.s > 6e6).slice(0, 12)
  console.log("  new regions >6MB dirty:"); for (const r of newer) console.log("    ", r.type.padEnd(22), r.start, "V", mb(r.v), "D+S", mb(r.d + r.s))
}
