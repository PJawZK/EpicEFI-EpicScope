/** Immutable timestamp query metadata. Canonical arrays are never sorted or rewritten.
 * Build once at source/range publication; CRC/value changes do not invalidate it.
 * Few runs: bounded run-local binary searches. Many runs: a separate original-index
 * permutation prevents repeated O(recordCount) searches through pathological runs.
 */
export interface TimeSpan { readonly start: number; readonly end: number; readonly run: number }
export interface TimeRun { readonly start: number; readonly end: number }
const indexes = new WeakMap<Float64Array, TimeQueryIndex>();
const RUN_SEARCH_LIMIT = 64;
export class TimeQueryIndex {
  readonly runs: readonly TimeRun[];
  readonly min: number;
  readonly max: number;
  readonly permutation: Uint32Array | undefined;
  private readonly eligible?: {
    readonly index: TimeQueryIndex;
    readonly original: Uint32Array;
    readonly blockEnds: Uint32Array;
  };

  constructor(readonly times: Float64Array, eligibility?: Uint8Array) {
    if (eligibility && eligibility.length !== times.length) throw new RangeError('Time eligibility must match source geometry');
    if (eligibility && eligibility.some((value, i) => value !== 1 || !Number.isFinite(times[i]))) {
      const original = Uint32Array.from(eligibility.keys()).filter(i => eligibility[i] === 1 && Number.isFinite(times[i]));
      const index = new TimeQueryIndex(Float64Array.from(original, i => times[i]!));
      const blockEnds = new Uint32Array(original.length);
      let end = original.length;
      for (let i = original.length - 1; i >= 0; i--) {
        if (i + 1 < original.length && original[i]! + 1 !== original[i + 1]) end = i + 1;
        blockEnds[i] = end;
      }
      this.eligible = {index, original, blockEnds};
      this.min = index.min;
      this.max = index.max;
      this.runs = index.runs.map(run => ({start: original[run.start]!, end: original[run.end - 1]! + 1}));
      return;
    }
    const runs: TimeRun[] = []; let start = -1, min = Infinity, max = -Infinity;
    for (let i = 0; i < times.length; i++) {
      const t = times[i]!;
      if (!Number.isFinite(t)) { if (start >= 0) runs.push({start,end:i}); start = -1; continue; }
      min = Math.min(min,t); max = Math.max(max,t);
      if (start < 0) start = i;
      else if (t < times[i-1]!) { runs.push({start,end:i}); start=i; }
    }
    if (start >= 0) runs.push({start,end:times.length});
    this.runs=runs;this.min=min;this.max=max;
    if (runs.length > RUN_SEARCH_LIMIT) {
      const count=runs.reduce((n,r)=>n+r.end-r.start,0),order=new Uint32Array(count);let at=0;
      for(const r of runs)for(let i=r.start;i<r.end;i++)order[at++]=i;
      order.sort((a,b)=>times[a]!-times[b]!||a-b);this.permutation=order;
    }
  }
  get monotonic(): boolean { return !this.eligible && this.runs.length === 1 && this.runs[0]!.start===0 && this.runs[0]!.end===this.times.length; }
  private compactBound(sourceIndex: number): number {
    const original = this.eligible!.original;
    let lo = 0, hi = original.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (original[mid]! < sourceIndex) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  bound(target:number, start:number, end:number, upper=false):number {
    if (this.eligible) {
      const compactEnd = this.compactBound(end);
      const position = this.eligible.index.bound(target, this.compactBound(start), compactEnd, upper);
      return position === compactEnd ? end : this.eligible.original[position]!;
    }
    while(start<end){const mid=start+Math.floor((end-start)/2);if(this.times[mid]!<target||(upper&&this.times[mid]===target))start=mid+1;else end=mid;}return start;
  }
  private orderBound(target:number,upper=false):number {
    const order=this.permutation!;let lo=0,hi=order.length;
    while(lo<hi){const m=(lo+hi)>>>1,t=this.times[order[m]!]!;if(t<target||(upper&&t===target))lo=m+1;else hi=m;}return lo;
  }
  runAt(index:number):number|undefined {
    if (this.eligible) {
      const position = this.compactBound(index);
      return this.eligible.original[position] === index ? this.eligible.index.runAt(position) : undefined;
    }
    let lo=0,hi=this.runs.length;while(lo<hi){const m=(lo+hi)>>>1;if(this.runs[m]!.start<=index)lo=m+1;else hi=m;}
    const r=this.runs[lo-1];return r&&index<r.end?lo-1:undefined;
  }
  spans(startMs:number,endMs:number,neighbors=false):TimeSpan[] {
    if (this.eligible) {
      const {index, original, blockEnds} = this.eligible;
      const spans: TimeSpan[] = [];
      for (const span of index.spans(startMs, endMs, neighbors)) {
        for (let i = span.start; i < span.end;) {
          const end = Math.min(blockEnds[i]!, span.end);
          spans.push({start: original[i]!, end: original[end - 1]! + 1, run: span.run});
          i = end;
        }
      }
      return spans;
    }
    const lo=Math.min(startMs,endMs),hi=Math.max(startMs,endMs);if(Number.isNaN(lo)||Number.isNaN(hi))throw new RangeError('Invalid time query');
    if(lo<=this.min&&hi>=this.max)return this.runs.map((r,run)=>({...r,run}));
    if(this.permutation && !neighbors){
      const a=this.orderBound(lo),b=this.orderBound(hi,true),selected=this.permutation.slice(a,b);selected.sort();const spans:TimeSpan[]=[];
      for(const i of selected){const run=this.runAt(i)!,last=spans.at(-1);if(last&&last.end===i&&last.run===run)spans[spans.length-1]={...last,end:i+1};else spans.push({start:i,end:i+1,run});}return spans;
    }
    // Neighbor queries on many runs use exact membership plus the nearest source
    // neighbors at each selected span. Empty bracketing queries use nearest time.
    if(this.permutation){const spans=this.spans(lo,hi);if(!spans.length){const i=this.nearest((lo+hi)/2);if(i===undefined)return [];const run=this.runAt(i)!,r=this.runs[run]!;return [{start:Math.max(r.start,i-1),end:Math.min(r.end,i+2),run}];}return spans.map(s=>({start:Math.max(this.runs[s.run]!.start,s.start-1),end:Math.min(this.runs[s.run]!.end,s.end+1),run:s.run}));}
    const spans:TimeSpan[]=[];
    this.runs.forEach((r,run)=>{if(this.times[r.end-1]!<lo||this.times[r.start]!>hi)return;let start=this.bound(lo,r.start,r.end),end=this.bound(hi,r.start,r.end,true);if(neighbors){start=Math.max(r.start,start-1);end=Math.min(r.end,end+1);}if(start<end)spans.push({start,end,run});});return spans;
  }
  /** Membership count without allocating/copying selected indices. Used for source
   * continuity evidence, never as authorization for time-ordered calculations. */
  count(startMs:number,endMs:number,strict=false):number {
    if (this.eligible) return this.eligible.index.count(startMs, endMs, strict);
    const lo=Math.min(startMs,endMs),hi=Math.max(startMs,endMs);
    if(Number.isNaN(lo)||Number.isNaN(hi))throw new RangeError('Invalid time query');
    if(this.permutation)return Math.max(0,this.orderBound(hi,!strict)-this.orderBound(lo,strict));
    let count=0;for(const r of this.runs)count+=Math.max(0,this.bound(hi,r.start,r.end,!strict)-this.bound(lo,r.start,r.end,strict));return count;
  }
  cover(startMs:number,endMs:number,neighbors=false):{startSampleIndex:number;sampleCount:number} {
    const spans=this.spans(startMs,endMs,neighbors);if(!spans.length)return {startSampleIndex:0,sampleCount:0};let start=Infinity,end=0;for(const s of spans){start=Math.min(start,s.start);end=Math.max(end,s.end);}return {startSampleIndex:start,sampleCount:end-start};
  }
  nearest(target:number,anchor?:number):number|undefined {
    if (this.eligible) {
      const position = anchor === undefined ? undefined : this.compactBound(anchor);
      if (position !== undefined && this.eligible.original[position] !== anchor) return undefined;
      const nearest = this.eligible.index.nearest(target, position);
      return nearest === undefined ? undefined : this.eligible.original[nearest];
    }
    if(!Number.isFinite(target)||target<this.min||target>this.max)return undefined;
    let best:number|undefined,distance=Infinity;
    const consider=(i:number)=>{const t=this.times[i];if(t===undefined||!Number.isFinite(t))return;const d=Math.abs(t-target);if(d<distance||(d===distance&&(best===undefined||t<this.times[best]!||(t===this.times[best]&&i<best)))){best=i;distance=d;}};
    if(anchor!==undefined&&!this.monotonic){const k=this.runAt(anchor),r=k===undefined?undefined:this.runs[k];if(!r||target<this.times[r.start]!||target>this.times[r.end-1]!)return undefined;const i=this.bound(target,r.start,r.end);if(i<r.end)consider(i);if(i>r.start)consider(this.bound(this.times[i-1]!,r.start,r.end));return best;}
    if(this.permutation){const at=this.orderBound(target),order=this.permutation;if(at<order.length)consider(order[at]!);if(at>0)consider(order[this.orderBound(this.times[order[at-1]!]!)]!);return best;}
    for(const r of this.runs){const i=this.bound(target,r.start,r.end);if(i<r.end)consider(i);if(i>r.start)consider(this.bound(this.times[i-1]!,r.start,r.end));}return best;
  }
  /** Temporal calculation requires an explicit original anchor when runs overlap.
   * Without an anchor, nonmonotonic histories are not interpolation authority. */
  bracket(target: number, anchor?: number): readonly [number, number] | undefined {
    if (this.eligible) {
      const position = anchor === undefined ? undefined : this.compactBound(anchor);
      if (position !== undefined && this.eligible.original[position] !== anchor) return undefined;
      const bracket = this.eligible.index.bracket(target, position);
      return bracket && [this.eligible.original[bracket[0]]!, this.eligible.original[bracket[1]]!];
    }
    const runId = anchor === undefined ? (this.monotonic ? 0 : undefined) : this.runAt(anchor);
    const run = runId === undefined ? undefined : this.runs[runId];
    if (!run || !Number.isFinite(target)) return undefined;
    const end = anchor === undefined ? run.end : anchor + 1;
    if (target < this.times[run.start]! || target > this.times[end - 1]!) return undefined;
    if (anchor !== undefined && this.times[anchor] === target) return [anchor, anchor];
    const high = this.bound(target, run.start, end);
    if (this.times[high] === target) return [high, high];
    return high > run.start && high < end ? [high - 1, high] : undefined;
  }
}
interface TimeGeometry {
  readonly eligibility: Uint8Array;
  readonly recovered: Uint8Array;
}
const geometries = new WeakMap<Float64Array, TimeGeometry>();

export function registerTimeGeometry(times: Float64Array, eligibility: Uint8Array, recovered: Uint8Array): void {
  if (eligibility.length !== times.length || recovered.length !== times.length) throw new RangeError('Time geometry length mismatch');
  geometries.set(times, {eligibility, recovered});
  indexes.delete(times);
}

export function sliceTimeAxis(times: Float64Array, start: number, end: number): Float64Array {
  const slice = times.slice(start, end);
  const geometry = geometries.get(times);
  if (geometry) registerTimeGeometry(slice, geometry.eligibility.subarray(start, end), geometry.recovered.subarray(start, end));
  return slice;
}

export function viewTimeAxis(times: Float64Array, start: number, end: number): Float64Array {
  const view = times.subarray(start, end);
  const geometry = geometries.get(times);
  if (geometry) registerTimeGeometry(view, geometry.eligibility.subarray(start, end), geometry.recovered.subarray(start, end));
  return view;
}

export function hasTimeGeometry(times: Float64Array): boolean {
  return geometries.has(times);
}

export function isRecoveredTimeSlot(times: Float64Array, index: number): boolean {
  return geometries.get(times)?.recovered[index] === 1;
}

export function canBridgeTimeSlots(times: Float64Array, left: number, right: number): boolean {
  for (let i = left + 1; i < right; i++) if (!isRecoveredTimeSlot(times, i)) return false;
  return true;
}

export function getTimeQueryIndex(times: Float64Array): TimeQueryIndex {
  let index = indexes.get(times);
  if (!index) {
    index = new TimeQueryIndex(times, geometries.get(times)?.eligibility);
    indexes.set(times, index);
  }
  return index;
}

/** Legacy temporal detectors cannot merge histories solely because timestamps
 * overlap. Order-independent aggregates can still consume all selected records. */
export function requireSingleMonotonicRun(times:Float64Array,origin:number,indices:readonly number[]):void {
  const index=getTimeQueryIndex(times);if(index.monotonic)return;
  let selectedRun:number|undefined;
  for(const sourceIndex of indices){const run=index.runAt(sourceIndex-origin);if(run===undefined)continue;if(selectedRun!==undefined&&run!==selectedRun)throw new RangeError('Temporal events require one monotonic source segment; selected records cross a backward-time boundary. Source data is unchanged.');selectedRun=run;}
}
