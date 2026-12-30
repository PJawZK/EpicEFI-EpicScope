import {createTimelineShell} from '../../apps/web/src/components/timeline-shell';
// Real-browser check for the canvas source-integrity bridge and click explanation.
import { buildRawViewportSeries } from '../../core/timeline/viewport-series';
import { createGraphViewport } from '../../apps/web/src/components/graph-viewport';
import { createParserDiagnosticsIndicator } from '../../apps/web/src/components/parser-diagnostics-indicator';

function batchPerformance(channelCount) {
  return {
    channelCount,
    cacheHitChannelIds: [],
    physicalReadCount: 0,
    physicalBytesRead: 0,
    physicalReadMs: 0,
  };
}

export async function runSourceIntegrityMarkerChecks() {
  const checks = [];
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  const graph = createGraphViewport();
  graph.setDiagnosticMarkerPlacement('inline');
  graph.element.style.width = '800px';
  graph.element.style.height = '280px';
  document.body.append(graph.element);

  const channel = { id: 'rpm', sourceName: 'RPM', displayName: 'RPM', unit: 'rpm', valueType: 'number' };
  const sampleCount = 101;
  const source = {
    sampleCount,
    sampleRangeForTime(startMs, endMs) {
      const start = Math.max(0, Math.floor(Math.min(startMs, endMs) / 10));
      const end = Math.min(sampleCount, Math.ceil(Math.max(startMs, endMs) / 10) + 1);
      return { startSampleIndex: start, sampleCount: Math.max(0, end - start) };
    },
    async readChannelRange(_id, start, count) {
      const validity = new Uint8Array(count).fill(1);
      const corruptLocalIndex = 50 - start;
      if (corruptLocalIndex >= 0 && corruptLocalIndex < count) validity[corruptLocalIndex] = 0;
      return {
        startSampleIndex: start,
        timeMs: Float64Array.from({ length: count }, (_, index) => (start + index) * 10),
        values: Float64Array.from({ length: count }, (_, index) => 1000 + start + index),
        validity,
      };
    },
    async readChannelsRange(ids, start, count) {
      const ranges = new Map();
      for (const id of ids) ranges.set(id, await this.readChannelRange(id, start, count));
      return { ranges, performance: batchPerformance(ids.length) };
    },
  };

  const full = { fullStartMs: 0, fullEndMs: 1000, visibleStartMs: 0, visibleEndMs: 1000 };
  const originalSetLineDash = CanvasRenderingContext2D.prototype.setLineDash;
  const originalMoveTo = CanvasRenderingContext2D.prototype.moveTo;
  const originalLineTo = CanvasRenderingContext2D.prototype.lineTo;
  let dotted = false;
  let pendingMove;
  const dottedSegments = [];
  CanvasRenderingContext2D.prototype.setLineDash = function(values) {
    dotted = Array.isArray(values) && values.length === 2 && values[0] === 3 && values[1] === 4;
    return originalSetLineDash.call(this, values);
  };
  CanvasRenderingContext2D.prototype.moveTo = function(x, y) {
    if (dotted) pendingMove = { x, y };
    return originalMoveTo.call(this, x, y);
  };
  CanvasRenderingContext2D.prototype.lineTo = function(x, y) {
    if (dotted && pendingMove) dottedSegments.push({ from: pendingMove, to: { x, y } });
    return originalLineTo.call(this, x, y);
  };

  try {
    const count = 320_005;
    for (const recovered of [false, true]) {
      const timeMs = new Float64Array(count).fill(10);
      const values = new Float64Array(count).fill(99);
      const validity = new Uint8Array(count);
      timeMs[0] = 0; values[0] = 1; validity[0] = 1;
      timeMs[count - 1] = 20; values[count - 1] = 3; validity[count - 1] = 1;
      if (recovered) { values[count - 2] = 2; validity[count - 2] = 1; }
      const points = buildRawViewportSeries({ startSampleIndex: 0, timeMs, values, validity }, 0, 20);
      assert(points.length === (recovered ? 3 : 2) && points[0].breakBefore && points.at(-1).breakBefore === !recovered, 'Large retry run changed source-gap continuity');
      if (recovered) assert(points[1].timeMs === 10 && points[1].value === 2 && !points[1].breakBefore, 'Large retry run lost its valid replacement');
      checks.push(`>320k retry samples preserve continuity with replacement=${recovered}`);
    }
    const range = {
      startSampleIndex: 0,
      timeMs: Float64Array.from({ length: count }, (_, i) => i),
      values: Float64Array.from({ length: count }, (_, i) => i),
      validity: new Uint8Array(count).fill(1),
    };
    const points = buildRawViewportSeries(range, 0, count - 1);
    assert(points.length === count && points[0].breakBefore && points.slice(1).every(point => !point.breakBefore) && points.at(-1).value === count - 1, 'Continuous large raw series lost samples or introduced gaps');
    checks.push('>320k continuous valid raw samples remain complete without artificial gaps');

    graph.setLog([channel], source, { startMs: 0, endMs: 1000, durationMs: 1000 });
    graph.setViewport(full);
    await graph.toggleChannel('rpm');

    const markers = [{ timeMs: 500, kind: 'corrupt-record', breaksContinuity: true, count: 1, message: 'Synthetic CRC failure' }];
    graph.setSourceIntegrity(source, markers);
    dottedSegments.length = 0;
    graph.setViewport(full);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    assert(dottedSegments.length > 0, 'Visible source corruption did not render a dotted trace bridge');
    const bridge = dottedSegments[0];
    assert(bridge.to.x > bridge.from.x && Math.abs(bridge.to.x - bridge.from.x) > 1, 'Integrity rendering used a vertical marker instead of spanning the trace interruption');
    checks.push('genuine source corruption renders a dotted bridge between trusted trace endpoints');

    const canvas = graph.element.querySelector('.graph-canvas');
    const rect = canvas.getBoundingClientRect();
    const markerX = rect.left + (bridge.from.x + bridge.to.x) / 2;
    const markerY = rect.top + rect.height / 2;
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: markerX, clientY: markerY }));
    const notice = graph.element.querySelector('.graph-toast');
    const message = graph.element.querySelector('.graph-toast-message')?.textContent ?? '';
    const details = notice.querySelector('.graph-toast-details');
    assert(message.includes('CRC exclusion') && !details.open, 'Marker did not show a compact category and collapsed details');
    details.querySelector('summary').click();
    assert(details.open && details.textContent.includes('dotted bridge'), 'Expanded marker lost technical evidence');
    assert(notice && !notice.hidden, 'Source-integrity explanation did not remain visible after marker press');
    checks.push('pressing the fixed warning marker opens a persistent source-data explanation');

    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert(!notice.hidden, 'Source-integrity explanation still auto-dismissed on a timer');
    checks.push('source-integrity explanation does not disappear on a timer');

    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    graph.dismissSourceIntegrityNotice(document.body);
    assert(notice.hidden, 'Outside press did not dismiss the source-integrity explanation');
    checks.push('host-routed outside press dismisses the source-integrity explanation');

    dottedSegments.length = 0;
    graph.setViewport({ fullStartMs: 0, fullEndMs: 180000, visibleStartMs: 0, visibleEndMs: 180000 });
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    assert(dottedSegments.length === 0, 'Integrity bridge remained rendered when zoomed beyond marker visibility range');
    checks.push('dotted trace bridges are suppressed when zoomed too far out to remain useful');
    canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:rect.left+6+500/180000*(rect.width-12),clientY:rect.top+rect.height/2}));assert(!notice.hidden&&notice.textContent.includes('Synthetic CRC failure'),'Full-log view hid the canonical source icon or its diagnostic');checks.push('full-log view retains source-anchored inspectable icons while suppressing long dotted bridges');
    graph.dismissSourceIntegrityNotice(document.body);
    const timeline=createTimelineShell();timeline.element.style.width='800px';document.body.append(timeline.element);await new Promise(r=>requestAnimationFrame(r));
    try{timeline.setTimeRange({startMs:0,endMs:180000,durationMs:180000},101);timeline.setSourceIntegrity(markers);const overview=timeline.element.querySelector('canvas'),pixel=overview.getContext('2d').getImageData(Math.floor(500/180000*overview.width),1,1,1).data;assert(pixel[0]>200&&pixel[1]<160,'Overview lost the shared source-integrity projection');timeline.setSourceIntegrity([]);const cleared=overview.getContext('2d').getImageData(Math.floor(500/180000*overview.width),1,1,1).data;assert(cleared[3]===0,'Overview retained an obsolete integrity mark');checks.push('overview uses the same source projection and clears source-replaced evidence');}finally{timeline.element.remove();}


    graph.setViewport(full);
    const unrelated = createParserDiagnosticsIndicator();
    unrelated.setDiagnostics([]);
    dottedSegments.length = 0;
    graph.setViewport(full);
    assert(dottedSegments.length > 0, 'An unrelated Parser view cleared graph-owned integrity state');
    checks.push('unrelated Parser UI updates cannot clear graph integrity state');

    graph.clearChannels();
    await graph.toggleChannel('rpm');
    dottedSegments.length = 0;
    graph.setViewport(full);
    assert(dottedSegments.length > 0, 'Workspace-style channel restoration lost retained markers');
    checks.push('channel restoration retains current source integrity without republishing diagnostics');

    const replacement = { ...source };
    graph.setLog([channel], replacement, { startMs: 0, endMs: 1000, durationMs: 1000 });
    graph.setViewport(full);
    await graph.toggleChannel('rpm');
    dottedSegments.length = 0;
    graph.setSourceIntegrity(source, markers);
    graph.setViewport(full);
    assert(dottedSegments.length === 0, 'An obsolete data source populated replacement markers');
    graph.setSourceIntegrity(replacement, markers);
    assert(dottedSegments.length > 0, 'Replacement source did not receive explicit markers');
    checks.push('source replacement clears markers and rejects obsolete source delivery');

    dottedSegments.length = 0;
    graph.disposeSourceIntegrity();
    graph.disposeSourceIntegrity();
    graph.setSourceIntegrity(replacement, markers);
    graph.setViewport(full);
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: markerX, clientY: markerY }));
    assert(dottedSegments.length === 0 && notice.hidden, 'Disposed overlay rendered or reopened evidence');
    graph.clear();
    graph.setSourceIntegrity(replacement, markers);
    assert(dottedSegments.length === 0, 'Cleared graph accepted obsolete markers');
    checks.push('overlay disposal is idempotent and prevents late rendering or popup reopening');

    return { passed: checks.length, checks };
  } finally {
    CanvasRenderingContext2D.prototype.setLineDash = originalSetLineDash;
    CanvasRenderingContext2D.prototype.moveTo = originalMoveTo;
    CanvasRenderingContext2D.prototype.lineTo = originalLineTo;
    graph.disposeSourceIntegrity();
    graph.element.remove();
  }
}

export async function runResponsiveMarkerChecks() {
  const {createLoggerPage} = await import('../../apps/web/src/pages/logger-page');
  const logger = createLoggerPage();
  const host = logger.element.querySelector('.graph-workspace');
  const layout = logger.headerTools.querySelector('.graph-layout-select');
  const arrange = logger.headerTools.querySelector('.graph-arrange-select');
  const preference = logger.headerTools.querySelector('.graph-diagnostic-placement');
  const toggle = logger.headerTools.querySelector('.graph-diagnostic-markers');
  logger.element.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:680px;z-index:99999';
  document.body.append(logger.element);
  const channel = {id:'rpm',sourceName:'RPM',displayName:'RPM',unit:'rpm',valueType:'number'};
  const range = {
    startSampleIndex:0,
    timeMs:Float64Array.from({length:101},(_,i)=>i*10),
    values:Float64Array.from({length:101},(_,i)=>1000+i),
    validity:new Uint8Array(101).fill(1),
  };
  const source = {sampleCount:101, async readChannelRange(){return range;}};
  const sourceId = {id:'responsive-marker',displayName:'responsive-marker.mlg',format:'MLG',sizeBytes:10};
  const diagnostic = {
    code:'mlg-crc-mismatch',severity:'warning',recoverable:true,timeMs:350,message:'Exact marker anchor',
    sourceIntegrity:{kind:'corrupt-record',breaksContinuity:true},
  };
  const secondDiagnostic = {
    ...diagnostic,code:'mlg-source-time-regression',message:'Coincident clock evidence',
    sourceIntegrity:{kind:'timestamp-gap',breaksContinuity:true},
  };
  const checks=[];
  const assert=(condition,message)=>{if(!condition)throw Error(message);};
  const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const select=async(control,value)=>{control.value=value;control.dispatchEvent(new Event('change',{bubbles:true}));await settle();};
  const panes=()=>[...host.querySelectorAll('.graph-window:not([hidden]) .graph-viewport')];
  let icons=[];
  const arc=CanvasRenderingContext2D.prototype.arc;
  CanvasRenderingContext2D.prototype.arc=function(x,y,r,...args){
    if(r===8&&this.canvas.closest('.logger-page')===logger.element)icons.push({x,y});
    return arc.call(this,x,y,r,...args);
  };
  try {
    assert(preference.value==='auto','Auto is not the default preference');
    logger.setLog({source:sourceId,channels:[channel],markers:[],diagnostics:[diagnostic],timeRange:{startMs:0,endMs:1000,durationMs:1000}},101,source);
    const state=logger.getWorkspaceState();
    await logger.restoreWorkspaceState({...state,workspaces:state.workspaces.map(workspace=>({
      ...workspace,layout:'single',channelIds:['rpm'],panes:workspace.panes.map(pane=>({...pane,channelIds:['rpm']})),
    }))});
    await settle();
    const [viewport]=panes();
    const canvas=viewport.querySelector('canvas');
    const strip=()=>Number.parseFloat(viewport.style.getPropertyValue('--graph-diagnostic-strip'));
    assert(viewport.dataset.diagnosticPlacement==='strip'&&strip()===22,'Roomy graph did not use a narrow strip');
    icons=[];
    await select(preference,'inline');
    const inlineIcon=icons.at(-1);
    icons=[];
    await select(preference,'strip');
    const stripIcon=icons.at(-1);
    assert(inlineIcon&&stripIcon&&inlineIcon.x===stripIcon.x&&stripIcon.y<inlineIcon.y,'Placement changed the horizontal time coordinate');
    const rect=canvas.getBoundingClientRect();
    const inspect=(x,y)=>canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:rect.left+x,clientY:rect.top+y}));
    inspect(stripIcon.x,stripIcon.y);
    const notice=viewport.querySelector('.graph-toast');
    const details=notice.querySelector('details');
    details.querySelector('summary').click();
    assert(!notice.hidden&&details.open&&details.textContent.includes('Exact marker anchor'),'Strip marker lost its technical details');
    logger.setDiagnostics([diagnostic,secondDiagnostic],sourceId);
    icons=[];
    await select(preference,'inline');
    icons=[];
    await select(preference,'strip');
    const [first,second]=icons.slice(-2);
    inspect(second.x,second.y);
    assert(first.x===second.x&&first.y!==second.y&&notice.querySelector('.graph-toast-message').textContent.includes('Clock discontinuity'),
      'Coincident categories lost their shared time or independent hit targets');
    logger.setDiagnostics([diagnostic],sourceId);
    checks.push('roomy graph uses a narrow strip with exact time alignment and inspectable category lanes');

    await select(preference,'auto');
    toggle.click();await settle();
    assert(strip()===0&&viewport.dataset.diagnosticPlacement==='none'&&logger.getParserDiagnosticsEvidence().includes(diagnostic),'Hiding markers reserved space or changed Parser evidence');
    toggle.click();await settle();
    assert(strip()===22,'Restoring markers did not restore the strip');
    logger.setDiagnostics([{...diagnostic,timeMs:2000}],sourceId);
    await settle();
    assert(strip()===0&&viewport.dataset.diagnosticPlacement==='none','Offscreen diagnostics reserved space');
    logger.setDiagnostics([diagnostic],sourceId);
    checks.push('hidden or offscreen events leave the full plotting height available');

    const resizePlot=async height=>{
      const chrome=host.getBoundingClientRect().height-canvas.getBoundingClientRect().height;
      host.style.height=`${height+chrome}px`;
      await settle();
    };
    await resizePlot(205);
    const roomyHysteresis=viewport.dataset.diagnosticPlacement;
    await resizePlot(165);
    assert(viewport.dataset.diagnosticPlacement==='inline','Compact resize did not restore inline markers');
    await select(preference,'strip');
    assert(viewport.dataset.diagnosticPlacement==='strip','Explicit Strip preference did not override compact Auto');
    await select(preference,'auto');
    await resizePlot(205);
    assert(roomyHysteresis==='strip'&&viewport.dataset.diagnosticPlacement==='inline','Separate entry and exit thresholds were lost');
    host.style.height='600px';await settle();
    host.style.width='280px';await settle();
    assert(viewport.dataset.diagnosticPlacement==='inline',`Narrow plot width ${canvas.getBoundingClientRect().width} used ${viewport.dataset.diagnosticPlacement} placement`);
    host.style.width='';await settle();
    assert(viewport.dataset.diagnosticPlacement==='strip','Restored plot width did not restore Auto strip');
    checks.push('individual width and height resize through stable Auto thresholds, with an explicit Strip override');

    await select(layout,'freeform');await select(arrange,'rows');
    assert(panes().length===5&&panes().every(pane=>pane.dataset.diagnosticPlacement==='inline'),'Five stacked graphs did not retain inline markers');
    const firstWindow=panes()[0].closest('.graph-window');
    firstWindow.querySelector('.graph-pane-maximize').click();await settle();
    assert(panes().length===1&&viewport.dataset.diagnosticPlacement==='strip','Maximized graph did not gain a strip');
    firstWindow.querySelector('.graph-pane-maximize').click();await settle();
    assert(panes().length===5&&panes().every(pane=>pane.dataset.diagnosticPlacement==='inline'),'Restored rows kept a strip');
    await select(layout,'single');
    assert(panes().length===1&&viewport.dataset.diagnosticPlacement==='strip','Removing panes did not reclaim strip space');
    checks.push('adding stacked graphs, maximizing, restoring and removing panes recomputes placement per graph');

    const dpr=Math.max(1,devicePixelRatio);
    assert(canvas.width===Math.round(Math.round(canvas.getBoundingClientRect().width)*dpr),'Scaled browser bitmap diverged from plot dimensions');
    checks.push('strip uses the existing canvas bitmap geometry at the browser scale');
    return {passed:checks.length,checks,dpr};
  } finally {
    CanvasRenderingContext2D.prototype.arc=arc;
    logger.disposeSourceIntegrity();
    logger.element.remove();
  }
}
