// Scripts that run inside the page. Kept small: the recorder only stores one timestamp per frame, and everything else is
// read after the window closes, so it adds as little as possible to the figures it produces.

// Installed before the app starts. Taps every connection to an AudioContext destination with an AnalyserNode, so "first audio"
// can be read from the signal that reaches the output instead of guessed from the transport state.
export const installScript = `(()=>{
const taps=[];
const nativeConnect=AudioNode.prototype.connect;
AudioNode.prototype.connect=function(destination,...rest){
  const result=nativeConnect.call(this,destination,...rest);
  if(destination instanceof AudioDestinationNode){
    const context=this.context;
    if(!context.__ixTap){const tap=context.createAnalyser();tap.fftSize=256;context.__ixTap=tap;taps.push(tap)}
    nativeConnect.call(this,context.__ixTap);
  }
  return result;
};
let session;
const viewport=()=>document.querySelector('[data-timeline-scroll-viewport="1"]');
window.__ix={
  taps,
  home:{left:0,top:0},
  // The timeline scrolls a fixed-size runway that starts centred; the loaded position is the one every interaction returns to.
  captureHome(){const el=viewport();this.home={left:el.scrollLeft,top:el.scrollTop};return this.home},
  start(){
    const times=new Float64Array(20000);let count=0;let running=true;let raf=0;
    const longTasks=[];const inputDelays=[];const loaf=[];
    const observers=[];
    const observe=(type,options,onEntry)=>{try{const o=new PerformanceObserver((list)=>{for(const e of list.getEntries())onEntry(e)});o.observe({type,...options});observers.push(o)}catch{}};
    observe('longtask',{},(e)=>longTasks.push(e.duration));
    observe('event',{durationThreshold:16},(e)=>inputDelays.push({name:e.name,duration:e.duration}));
    observe('long-animation-frame',{},(e)=>loaf.push({duration:e.duration,blocking:e.blockingDuration,scripts:e.scripts.map((s)=>s.sourceURL.split('/').at(-1)+':'+s.sourceCharPosition+' '+(s.sourceFunctionName||s.invoker)+' '+Math.round(s.duration)+'ms')}));
    const el=viewport();const x0=el?.scrollLeft??0;const y0=el?.scrollTop??0;const scroll={dx:0,dy:0};
    const onScroll=()=>{scroll.dx=Math.max(scroll.dx,Math.abs(el.scrollLeft-x0));scroll.dy=Math.max(scroll.dy,Math.abs(el.scrollTop-y0))};
    el?.addEventListener('scroll',onScroll,{passive:true});
    const loop=(now)=>{if(!running)return;if(count<times.length)times[count++]=now;raf=requestAnimationFrame(loop)};
    raf=requestAnimationFrame(loop);
    session={stop(){running=false;cancelAnimationFrame(raf);for(const o of observers)o.disconnect();el?.removeEventListener('scroll',onScroll);return {times:Array.from(times.subarray(0,count)),longTasks,inputDelays,loaf,scroll,visibility:document.visibilityState}}};
    return true;
  },
  stop(){const result=session.stop();session=undefined;return result},
  // Resolves with the timings of one Play press: input to first changed playhead, input to first signal at the output, and the longest frame in the next second.
  armPlay(){
    return new Promise((resolve,reject)=>{
      const button=document.querySelector("button[aria-label='Play']");
      const playhead=()=>Number(document.querySelector('[aria-label="Playhead position"]')?.getAttribute('aria-valuenow'));
      const start=playhead();
      const buffer=new Float32Array(256);
      button.addEventListener('click',(event)=>{
        const t0=event.timeStamp;const frames=[];let firstPlayhead=null;let firstAudio=null;let previous=0;
        // The playhead is read at the start of a frame, so the frame after it is the first one that can show it on screen.
        const afterPaint=(record)=>{requestAnimationFrame(()=>record(performance.now()-t0))};
        const loop=(now)=>{
          if(previous)frames.push(now-previous);previous=now;
          if(firstPlayhead===null&&playhead()>start){firstPlayhead=-1;afterPaint((ms)=>{firstPlayhead=ms})}
          if(firstAudio===null){for(const tap of taps){tap.getFloatTimeDomainData(buffer);if(buffer.some((v)=>Math.abs(v)>1e-4)){firstAudio=performance.now()-t0;break}}}
          if(performance.now()-t0<1200)requestAnimationFrame(loop);
          else resolve({firstPlayheadMs:firstPlayhead,firstAudioMs:firstAudio,worstFrameMs:Math.max(0,...frames),frames:frames.length,outputLatencyMs:(taps[0]?.context.outputLatency??0)*1000});
        };
        requestAnimationFrame(loop);
      },{once:true,capture:true});
      setTimeout(()=>reject(new Error('Play was never pressed')),8000);
    });
  },
};
})()`

// Idle frame cadence in Hz over one second, read on a settled page.
export const idleCadence = "new Promise((resolve)=>{const t=[];const f=(n)=>{t.push(n);if(n-t[0]<1500)requestAnimationFrame(f);else{const d=t.slice(1).map((x,i)=>x-t[i]).sort((a,b)=>a-b);resolve({hz:1000/d[d.length>>1],visibility:document.visibilityState,dpr:devicePixelRatio,width:innerWidth,height:innerHeight})}};requestAnimationFrame(f)})"

const playheadRead = "Number(document.querySelector('[aria-label=\"Playhead position\"]')?.getAttribute('aria-valuenow'))"

export const readPlayhead = playheadRead

export const viewportRect = "(()=>{const r=document.querySelector('[data-timeline-scroll-viewport=\"1\"]').getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom}})()"

export const rulerRect = "(()=>{const r=document.querySelector('[data-timeline-ruler=\"1\"]').getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom}})()"

export const resetScroll = "(()=>{const v=document.querySelector('[data-timeline-scroll-viewport=\"1\"]');v.scrollLeft=window.__ix.home.left;v.scrollTop=window.__ix.home.top;return true})()"

// Pixels per bar from the first two numbered ruler markers. It follows the zoom smoothly, unlike a clip width (a clip wider than the viewport is cut to it).
// Bar number at the left edge of the viewport (fractional). The timeline recentres its scroll runway, so scrollLeft stays fixed while the view moves in time; this is what moves.
export const visibleStartBar = "(()=>{const left=document.querySelector('[data-timeline-scroll-viewport=\"1\"]').getBoundingClientRect().left;const markers=[...document.querySelector('[data-timeline-ruler=\"1\"]').querySelectorAll('*')].filter((e)=>e.children.length===0&&/^\\d+$/.test(e.textContent.trim())).map((e)=>({bar:Number(e.textContent),x:e.getBoundingClientRect().left})).filter((m)=>m.x>-50000).slice(0,2);return markers.length<2?null:markers[0].bar-(markers[0].x-left)*(markers[1].bar-markers[0].bar)/(markers[1].x-markers[0].x)})()"

export const pixelsPerBar = "(()=>{const markers=[...document.querySelector('[data-timeline-ruler=\"1\"]').querySelectorAll('*')].filter((e)=>e.children.length===0&&/^\\d+$/.test(e.textContent.trim())).map((e)=>({bar:Number(e.textContent),x:e.getBoundingClientRect().left})).filter((m)=>m.x>-50000).slice(0,2);return markers.length<2?null:(markers[1].x-markers[0].x)/(markers[1].bar-markers[0].bar)})()"

export const scrollState = "(()=>{const v=document.querySelector('[data-timeline-scroll-viewport=\"1\"]');return {left:v.scrollLeft,top:v.scrollTop,maxLeft:v.scrollWidth-v.clientWidth,maxTop:v.scrollHeight-v.clientHeight}})()"

// The clip in the n-th lane (never a drag preview), with its lane and screen rectangle.
export const clipInLane = (laneIndex: number) => `(()=>{const lane=document.querySelectorAll('[data-timeline-track-lane]')[${laneIndex}];const clip=[...lane.querySelectorAll('[data-timeline-clip-id]')].find((c)=>!c.getAttribute('data-timeline-clip-id').startsWith('__'));if(!clip)return null;const r=clip.getBoundingClientRect();return {id:clip.getAttribute('data-timeline-clip-id'),lane:lane.getAttribute('data-timeline-track-lane'),label:clip.getAttribute('aria-label'),titleY:(()=>{const t=clip.querySelector('[data-clip-title-bar]').getBoundingClientRect();return t.top+t.height/2})(),left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width}})()`

export const clipById = (id: string) => `(()=>{const clip=document.querySelector('[data-timeline-clip-id=${JSON.stringify(id)}]');if(!clip)return null;const r=clip.getBoundingClientRect();return {id:${JSON.stringify(id)},lane:clip.closest('[data-timeline-track-lane]')?.getAttribute('data-timeline-track-lane'),label:clip.getAttribute('aria-label'),titleY:(()=>{const t=clip.querySelector('[data-clip-title-bar]').getBoundingClientRect();return t.top+t.height/2})(),left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width}})()`

export const laneTop = (laneIndex: number) => `document.querySelectorAll('[data-timeline-track-lane]')[${laneIndex}].getBoundingClientRect().top`

export const buttonCenter = (label: string) => `(()=>{const r=document.querySelector("button[aria-label='${label}']").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`

export const transportState = "document.querySelector(\"button[aria-label='Pause']\")!==null?'playing':'paused'"
