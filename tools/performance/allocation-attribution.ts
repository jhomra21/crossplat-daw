import { z } from "zod"

// Page-side shim for attributing typed-array allocation to call sites. Inject it with Page.addScriptToEvaluateOnNewDocument,
// call window.__allocation.reset() when the window starts and window.__allocation.read() when it ends.
// It counts, per call site (the two innermost frames outside the shim): typed array and ArrayBuffer constructions, slice() copies,
// Blob.arrayBuffer reads; and per message type the plane bytes posted through a MessagePort or Worker, split into structured-clone
// copies and transferred buffers. Resizable or growing buffers and allocations made inside workers are not seen.
export const allocationShim = `(()=>{
const sites=new Map(),messages=new Map()
let on=false,startedAt=0
const site=(depth=2,skip)=>{const limit=Error.stackTraceLimit
Error.stackTraceLimit=60
const lines=(new Error().stack||'').split('\\n').slice(3)
Error.stackTraceLimit=limit
const frames=lines.map((line)=>line.trim().replace(/^at /,'').replace(/https?:\\/\\/[^/]+\\/(?:assets\\/)?/g,'')).filter((line)=>!skip||!skip.test(line))
return frames.slice(0,depth).join(' < ')}
const add=(kind,bytes,depth,skip)=>{if(!on||!(bytes>0))return
const key=kind+'|'+site(depth,skip)
const entry=sites.get(key)||{kind,site:key.slice(kind.length+1),calls:0,bytes:0}
entry.calls++;entry.bytes+=bytes;sites.set(key,entry)}
const constructed=(native,args)=>{const first=args[0]
const size=native.BYTES_PER_ELEMENT||1
if(typeof first==='number')return first*size
if(first instanceof ArrayBuffer||(typeof SharedArrayBuffer!=='undefined'&&first instanceof SharedArrayBuffer))return 0
return first&&typeof first.length==='number'?first.length*size:0}
for(const name of ['Float32Array','Uint8Array','ArrayBuffer']){
const native=globalThis[name]
globalThis[name]=new Proxy(native,{construct(target,args,newTarget){add(name,constructed(target,args));return Reflect.construct(target,args,newTarget)}})
const slice=native.prototype.slice
native.prototype.slice=function(...args){const result=slice.apply(this,args);add(name+'.slice',result.byteLength);return result}}
const blobBuffer=Blob.prototype.arrayBuffer
Blob.prototype.arrayBuffer=function(){add('Blob.arrayBuffer',this.size,3,/Blob\\.arrayBuffer|\\(<anonymous>|media-pages|\\/?src-[\\w-]+\\.js|Reader|Source|Orchestrator|Backing|Format/);return blobBuffer.call(this)}
const planeBytes=(message)=>{let total=0
if(message&&Array.isArray(message.planes))for(const plane of message.planes)total+=plane.byteLength||0
return total}
const transferred=(rest)=>{const list=Array.isArray(rest[0])?rest[0]:rest[0]&&rest[0].transfer
return Array.isArray(list)?list.reduce((sum,item)=>sum+(item.byteLength||0),0):0}
const wrapPost=(proto)=>{const post=proto.postMessage
proto.postMessage=function(message,...rest){if(on&&message&&typeof message.type==='string'){const bytes=planeBytes(message)
const moved=transferred(rest)
if(bytes>0){const entry=messages.get(message.type)||{type:message.type,posts:0,planeBytes:0,transferredBytes:0}
entry.posts++;entry.planeBytes+=bytes;entry.transferredBytes+=Math.min(bytes,moved);messages.set(message.type,entry)}}
return post.call(this,message,...rest)}}
wrapPost(MessagePort.prototype)
wrapPost(Worker.prototype)
window.__allocation={
reset(){sites.clear();messages.clear();startedAt=performance.now();on=true},
read(){on=false;return {seconds:(performance.now()-startedAt)/1000,sites:[...sites.values()],messages:[...messages.values()]}}}
})()`

export const allocationReportSchema = z.object({
  seconds: z.number(),
  sites: z.array(z.object({ kind: z.string(), site: z.string(), calls: z.number(), bytes: z.number() })),
  messages: z.array(z.object({ type: z.string(), posts: z.number(), planeBytes: z.number(), transferredBytes: z.number() })),
})

export type AllocationReport = z.infer<typeof allocationReportSchema>

const megabytesPerSecond = (bytes: number, seconds: number) => bytes / 1_048_576 / seconds

export const allocationTable = (report: AllocationReport, limit = 15) => {
  const sites = [...report.sites].sort((a, b) => b.bytes - a.bytes)
  const total = sites.reduce((sum, entry) => sum + entry.bytes, 0)

  const rows = [
    `allocation by call site over ${report.seconds.toFixed(1)} s (total ${megabytesPerSecond(total, report.seconds).toFixed(2)} MB/s)`,
    "| MB/s | calls/s | kind | site |",
    "| ---: | ---: | --- | --- |",
    ...sites.slice(0, limit).map((entry) => `| ${megabytesPerSecond(entry.bytes, report.seconds).toFixed(2)} | ${(entry.calls / report.seconds).toFixed(1)} | ${entry.kind} | ${entry.site} |`),
    "",
    "| message type | posts/s | plane MB/s | transferred MB/s |",
    "| --- | ---: | ---: | ---: |",
    ...[...report.messages].sort((a, b) => b.planeBytes - a.planeBytes).map((entry) => `| ${entry.type} | ${(entry.posts / report.seconds).toFixed(1)} | ${megabytesPerSecond(entry.planeBytes, report.seconds).toFixed(2)} | ${megabytesPerSecond(entry.transferredBytes, report.seconds).toFixed(2)} |`),
  ]

  return rows.join("\n")
}

export const totalMegabytesPerSecond = (report: AllocationReport) => megabytesPerSecond(report.sites.reduce((sum, entry) => sum + entry.bytes, 0), report.seconds)
