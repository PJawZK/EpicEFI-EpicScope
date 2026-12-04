import { createMsqSaveSession } from '../adapters/msq-save-session';
import { prepareMsqInWorker } from '../adapters/msq-write-preparation';
import type { IniMsqWriteCatalog } from '../../../../core/parsers/ini/ini-msq-write-policy';
import { createDiagnosticsView } from '../components/diagnostics-view';
import { captureDiagnostics } from '../observability/capture';
import { buildDiagnosticsBundle } from '../observability/export';
import { createSessionPersistence } from '../observability/session-persistence';
import type { Operation } from '../observability/operation';
import { createObservabilitySession } from '../observability/session';
import { recordRuntimeError, runtimeErrorCount, runtimeRejectionEntry } from '../observability/producers/runtime-errors';
import type { Origin } from '../observability/record';
import { loadIniTableEditorDefinitions, saveIniTableEditorDefinitions } from '../state/ini-table-editor-storage';
import type { IniTableEditorDefinition } from '../../../../core/parsers/ini/ini-table-editor-parser';
import type {
  ChannelDefinition,
  ImportedLogSummary,
  LogSourceIdentity,
  NumericChannelDataSource,
} from '../../../../core/log-model/log-types';
import {
  bindChannelCatalogToLog,
  type BoundChannelCatalog,
} from '../../../../core/channels/channel-binding';
import type { ChannelCatalog } from '../../../../core/channels/channel-catalog';
import { MlgFormatError } from '../../../../core/parsers/mlg/mlg-errors';
import { createMsqDocumentLoader, msqFilePicker, msqFilePickerUnavailable } from '../adapters/msq-document-loader';
import { type TuneModel } from '../../../../core/tune/tune-model';
import { PersistenceFormatError } from '../../../../core/persistence/versioned-artifact';
import { importIniFile } from '../adapters/ini-file-import';
import { importMlgFile } from '../adapters/mlg-file-import';
import { clearPersistentChannelCache } from '../adapters/persistent-channel-cache';
import {
  importMlgFileStaged,
  supportsStagedMlgWorker,
  type StagedMlgImportHandle,
} from '../adapters/mlg-staged-import';
import { createLoggerPage } from '../pages/logger-page';
import { createAnalyzerPage } from '../pages/analyzer-page';
import { createHistogramPage } from '../pages/histogram-page';
import { createPerformanceDiagnostics } from '../components/performance-diagnostics';
import { projectCurrentHealth } from '../observability/health-rules';
import type { BugReportRuntimeErrorEntry } from '../observability/reports/runtime-report';
import { createApplicationWorkspaceLocalStorageAdapter } from '../adapters/application-workspace-local-storage';
import { createIniCatalogLocalStorageAdapter } from '../adapters/ini-catalog-local-storage';
import { createWorkspaceLocalStorageAdapter } from '../adapters/workspace-local-storage';
import {
  mergeLogSpecificWorkspaceState,
  migrateReusableChannelAssignmentsFromLog,
} from '../state/application-workspace-persistence';
import {
  createWorkspaceHistory,
  type WebWorkspaceState,
} from '../state/workspace-state';
import { SHIM_CAPTURE_SOURCE_EVENT, type ShimCaptureSourceEventDetail } from './shim-capture-source-event';
import { SHIM_CHANNEL_CATALOG_EVENT, type ShimChannelCatalogEventDetail } from './shim-channel-catalog-event';

function mlgTailStatus(diagnostics: readonly { readonly code: string }[]): string {
  return diagnostics.some(d => d.code === 'mlg-incomplete-tail') ? ' · incomplete tail excluded' : '';
}

function importErrorMessage(error: unknown): string {
  if (error instanceof MlgFormatError) {
    return `${error.message} [${error.code}]`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unknown MLG import error.';
}

const appObservability = new WeakMap<HTMLElement, { session: ReturnType<typeof createObservabilitySession>; persistence: ReturnType<typeof createSessionPersistence>; dispose: () => void }>();

/** Read-only session lens for Diagnostics/report consumers; no domain mutation API. */
export function getAppObservabilitySnapshot(root: HTMLElement) {
  const entry = appObservability.get(root);
  return entry ? { sessionId: entry.session.sessionId, records: entry.session.recorder.snapshot(), health: entry.session.recorder.status(), persistence: entry.persistence.snapshot() } : undefined;
}

export function mountAppShell(root: HTMLElement): void {
  appObservability.get(root)?.dispose();
  root.replaceChildren();
  const observability = createObservabilitySession({ maxRecordBytes: 8192, detectAnomalies: true });
  const recorder = observability.recorder;
  let diagnosticHealthTimer: ReturnType<typeof setInterval> | undefined;
  const persistence = createSessionPersistence(observability);
  let activeMode: EpicScopeMode = 'logger';

  const app = document.createElement('div');
  app.className = 'epicscope-app';

  const sourceLoadOperations = new WeakMap<object, string>();
  let activeSourceLoad: Operation | undefined;
  const finishSourceLoad = (operation: Operation | undefined, outcome: 'success' | 'failure' | 'cancelled' | 'superseded'): void => {
    if (!operation) return;
    if (!operation.finish(outcome)) operation.staleCompletion('load-completion-after-terminal');
    if (activeSourceLoad === operation) activeSourceLoad = undefined;
  };
  const loggerPage = createLoggerPage({ recorder, sourceContext: source => ({ sourceIdentity: source.id, ...(sourceLoadOperations.has(source) ? { operationId: sourceLoadOperations.get(source)! } : {}) }) });
  const analyzerPage = createAnalyzerPage(recorder);
  analyzerPage.setActive(false);
  const histogramPage = createHistogramPage(recorder);
  const performanceDiagnostics = createPerformanceDiagnostics(recorder);
  performanceDiagnostics.setRuntimeMemoryProvider(() => ({
    activeTraceRangeBytes: loggerPage.getRuntimeDiagnosticSnapshot().activeTraceRangeBytes,
  }));

  const rememberRuntimeError = (entry: BugReportRuntimeErrorEntry): void => recordRuntimeError(recorder, entry, activeMode);

  const onRuntimeError = (event: ErrorEvent): void => {
    try {
      rememberRuntimeError({
        time: Date.now(),
        kind: 'error',
        message: event.message || 'Unknown runtime error',
        ...(event.filename ? { source: event.filename } : {}),
        ...(event.lineno ? { line: event.lineno } : {}),
        ...(event.colno ? { column: event.colno } : {}),
        ...(event.error instanceof Error && event.error.stack ? { stack: event.error.stack } : {}),
      });
    } catch {
      rememberRuntimeError({ time: Date.now(), kind: 'error', message: 'Runtime error details unavailable' });
    }
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    rememberRuntimeError(runtimeRejectionEntry(event.reason));
  };

  let checkMsqExternal: () => Promise<void> = async () => {};
  let disposeMsqSave: () => void = () => {};
  let msqSave: ReturnType<typeof createMsqSaveSession> | undefined;
  const onMsqFocus = (): void => { if(document.visibilityState==='visible')void checkMsqExternal(); };

  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) observability.checkpoint('page.suspended');
    else {observability.end();disposeMsqSave();}
    if (event.persisted) void persistence.flush();
    else void persistence.dispose();
  };
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) {observability.checkpoint('page.resumed');void checkMsqExternal();}
  };
  const onVisibility = (): void => {
    recorder.record({ recordKind: 'event', subsystem: 'application', component: 'document', name: 'document.visibility.changed', origin: 'system', activeView: activeMode, metadata: { visibility: document.visibilityState } });
    if (document.visibilityState === 'hidden') void persistence.flush();
    else void checkMsqExternal();
  };
  window.addEventListener('error', onRuntimeError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('focus',onMsqFocus);
  document.addEventListener('visibilitychange', onVisibility);
  appObservability.set(root, { session: observability, persistence, dispose() {
    window.removeEventListener('error', onRuntimeError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('focus',onMsqFocus);disposeMsqSave();checkMsqExternal=async()=>{};
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('pointerdown', onTransientPointerDown, true);
    // Domain controllers can own observers/gesture state while active. Deactivate
    // Analyzer before the shell DOM is replaced so those owners release detached
    // view resources rather than waiting for a future navigation event.
    analyzerPage.dispose();
    loggerPage.disposeSourceIntegrity();
    diagnosticExport?.abort();
    if (diagnosticHealthTimer !== undefined) clearInterval(diagnosticHealthTimer);
    observability.end();
    void persistence.dispose();
  } });

  const header = document.createElement('header');
  header.className = 'app-header';
  header.innerHTML = `
    <div class="header-left">
      <div class="brand-switch">
        <button type="button" class="brand brand-button" aria-label="EpicScope workspace menu" aria-haspopup="menu" aria-expanded="false">
          <span class="brand-product">EpicScope</span>
          <span class="brand-chevron" aria-hidden="true"></span>
        </button>
        <div class="global-switch-menu" role="menu" hidden>
          <div class="global-switch-head">
            <strong>EpicScope</strong>
            <small>Analysis workspace</small>
          </div>
          <button type="button" class="global-module-choice global-module-choice--active" data-epicscope-mode="logger" role="menuitem" aria-current="page">
            <span>
              <strong>Logger</strong>
              <small>Recorded log viewing and navigation</small>
            </span>
            <span class="module-state">Active</span>
          </button>
          <button type="button" class="global-module-choice" data-epicscope-mode="analyzer" role="menuitem" aria-current="false">
            <span>
              <strong>Analyzer</strong>
              <small>Range comparison and channel analysis</small>
            </span>
            <span class="module-state">Available</span>
          </button>
          <button type="button" class="global-module-choice" data-epicscope-mode="histogram" role="menuitem" aria-current="false">
            <span>
              <strong>Histogram</strong>
              <small>Distribution and binned analysis</small>
            </span>
            <span class="module-state">Available</span>
          </button>
        </div>
      </div>
      <div class="graph-selector-slot"></div>
      <div class="analyzer-selector-slot" hidden></div>
      <div class="histogram-selector-slot" hidden></div>
    </div>
    <div class="header-context">
      <span class="mode-chip">RECORDED</span>
      <span class="loaded-log" title="Loaded recorded log"><span>Log</span><strong>No log loaded</strong></span>
    </div>
    <div class="header-actions">
      <div class="load-data-wrap">
        <button type="button" class="load-data-button" aria-haspopup="menu" aria-expanded="false">Load Data <span aria-hidden="true">▾</span></button>
        <div class="load-data-menu" role="menu" hidden>
          <div class="load-data-menu-head">
            <strong>Load Data</strong>
            <small>Choose the source to add to the current workspace.</small>
          </div>
          <button type="button" class="open-log source-load-button" data-load-state="idle" role="menuitem">
            <strong>Open Log…</strong><small>MLG recorded log</small>
          </button>
          <button type="button" class="load-ini source-load-button" data-load-state="idle" role="menuitem">
            <strong>Load INI…</strong><small>Firmware channel catalog</small>
          </button>
          <button type="button" class="load-msq source-load-button" data-load-state="idle" role="menuitem">
            <strong>Load MSQ…</strong><small>Tune values and tables</small>
          </button>
        </div>
      </div>
      <div class="logger-tools-slot"></div>
      <button type="button" class="workspace-undo" disabled title="Undo workspace change">↶</button>
      <button type="button" class="workspace-redo" disabled title="Redo workspace change">↷</button>
      <div class="settings-wrap">
        <button type="button" class="settings-button" aria-label="Open EpicScope menu and settings" title="Menu and settings" aria-haspopup="dialog" aria-expanded="false">☰</button>
        <div class="settings-popover" role="dialog" aria-label="EpicScope settings" hidden>
          <div class="settings-popover-head">
            <strong>Settings</strong>
            <small>Current Web session</small>
          </div>
          <label class="settings-field">
            <span>Playback speed</span>
            <select class="setting-playback-speed">
              <option value="0.25">0.25×</option>
              <option value="0.5">0.5×</option>
              <option value="1" selected>1×</option>
              <option value="2">2×</option>
              <option value="4">4×</option>
            </select>
          </label>
          <label class="settings-toggle">
            <input type="checkbox" class="setting-sample-points" checked />
            <span>
              <strong>High-zoom sample points</strong>
              <small>Show individual recorded points at extreme zoom.</small>
            </span>
          </label>
          <label class="settings-toggle">
            <input type="checkbox" class="setting-overview-traces" checked />
            <span>
              <strong>Timeline overview traces</strong>
              <small>Show active-channel traces in the whole-log overview.</small>
            </span>
          </label>
          <label class="settings-toggle">
            <input type="checkbox" class="setting-performance" checked />
            <span>
              <strong>Performance diagnostics</strong>
              <small>Show the Perf control in the status bar.</small>
            </span>
          </label>
          <div class="settings-shortcuts">
            <div>
              <strong>Keyboard shortcuts</strong>
              <small>Open the Logger shortcut reference.</small>
            </div>
            <div class="settings-shortcuts-slot"></div>
          </div>
          <div class="settings-ini-source">
            <div>
              <strong>INI channel catalog</strong>
              <small class="settings-ini-status">No INI catalog loaded.</small>
            </div>
            <button type="button" class="setting-unload-ini" disabled>Unload INI</button>
          </div>
          <div class="settings-persistence">
            <div>
              <strong>Saved workspace</strong>
              <small class="settings-persistence-status">Workspace structure is saved locally in this browser.</small>
            </div>
            <button type="button" class="setting-forget-workspace" disabled>Forget saved log view</button>
          </div>
          <div class="settings-persistence">
            <div>
              <strong>Decoded channel cache</strong>
              <small class="settings-channel-cache-status">Up to 128 recently decoded channels are retained locally.</small>
            </div>
            <button type="button" class="setting-clear-channel-cache">Clear channel cache</button>
          </div>
          <p class="settings-note">Layouts/channel assignments are reusable across logs. Cursor, A/B, markers and ranges remain log-specific.</p>
        </div>
      </div>
    </div>
  `;

  const footer = document.createElement('footer');
  footer.className = 'status-bar';
  footer.innerHTML = `
    <div class="footer-utility-actions">
      <div class="diagnostics-slot"></div>
      <div class="performance-diagnostics-slot"></div>
      <div class="bug-report-slot"></div>
    </div>
    <span class="app-status">Ready</span>
    <span>Local analysis</span>
    <span class="grow"></span>
    <span class="parser-status">LOG-MLG · local file parsing</span>
  `;

  const graphSelectorSlot = header.querySelector<HTMLElement>('.graph-selector-slot');
  const analyzerSelectorSlot = header.querySelector<HTMLElement>('.analyzer-selector-slot');
  const histogramSelectorSlot = header.querySelector<HTMLElement>('.histogram-selector-slot');
  const loggerToolsSlot = header.querySelector<HTMLElement>('.logger-tools-slot');
  const settingsShortcutsSlot = header.querySelector<HTMLElement>('.settings-shortcuts-slot');
  const diagnosticsSlot = footer.querySelector<HTMLElement>('.diagnostics-slot');
  const performanceDiagnosticsSlot = footer.querySelector<HTMLElement>('.performance-diagnostics-slot');
  const bugReportSlot = footer.querySelector<HTMLElement>('.bug-report-slot');
  if (!graphSelectorSlot || !analyzerSelectorSlot || !histogramSelectorSlot || !loggerToolsSlot || !settingsShortcutsSlot || !diagnosticsSlot || !performanceDiagnosticsSlot || !bugReportSlot) {
    throw new Error('EpicScope application shell control slots are incomplete.');
  }
  graphSelectorSlot.append(loggerPage.graphSelector);
  analyzerSelectorSlot.append(analyzerPage.headerControl);
  histogramSelectorSlot.append(histogramPage.headerControl);
  loggerToolsSlot.append(loggerPage.headerTools);
  settingsShortcutsSlot.append(loggerPage.keyboardShortcutsControl);
  diagnosticsSlot.append(loggerPage.diagnosticsControl);
  performanceDiagnosticsSlot.append(performanceDiagnostics.element);

  const bugReportButton = document.createElement('button');
  bugReportButton.type = 'button';
  bugReportButton.className = 'bug-report-button utility-action-button';
  bugReportButton.innerHTML = '<span class="utility-action-symbol" aria-hidden="true">⚑</span><span>Diagnostics</span><span class="bug-report-status" aria-hidden="true">—</span>';
  bugReportButton.title = 'Capture EpicScope runtime diagnostics';
  bugReportButton.setAttribute('aria-haspopup', 'dialog');
  bugReportButton.setAttribute('aria-expanded', 'false');

  const bugReportPopover = document.createElement('div');
  bugReportPopover.className = 'bug-report-popover';
  bugReportPopover.setAttribute('role', 'dialog');
  bugReportPopover.setAttribute('aria-label', 'EpicScope Diagnostics');
  bugReportPopover.hidden = true;
  bugReportPopover.innerHTML = `
    <div class="bug-report-panel">
      <header>
        <div>
          <strong>EpicScope Diagnostics</strong>
          <small>One captured session: health, timeline, operations, performance, Parser and recovery</small>
        </div>
        <button type="button" class="bug-report-close" aria-label="Close report">×</button>
      </header>
      <div class="bug-report-health"></div>
      <div class="diagnostics-view-slot"></div>
      <textarea hidden class="bug-report-text" readonly spellcheck="false" aria-label="EpicScope bug report text"></textarea>
      <footer>
        <button type="button" class="bug-report-copy">Copy report</button>
        <button type="button" class="bug-report-export">Export .txt</button>
        <button type="button" class="diagnostics-export-bundle">Export diagnostic ZIP</button>
        <span class="diagnostics-export-status" role="status"></span>
        <button type="button" class="bug-report-footer-close">Close</button>
      </footer>
    </div>
  `;
  const diagnosticsView = createDiagnosticsView(() => refreshBugReport(), lens => {
    const area = bugReportPopover.querySelector<HTMLTextAreaElement>('.bug-report-text');
    if (area) area.hidden = lens !== 'Export report';
  });
  bugReportPopover.querySelector('.diagnostics-view-slot')!.append(diagnosticsView.element);
  let diagnosticExport: AbortController | undefined;
  const bugReportWrap = document.createElement('div');
  bugReportWrap.className = 'bug-report-wrap';
  bugReportWrap.append(bugReportButton, bugReportPopover);
  bugReportSlot.append(bugReportWrap);

  const closeTransientSurface = (trigger: HTMLElement): void => {
    if (trigger === bugReportButton) diagnosticExport?.abort();
    trigger.setAttribute('aria-expanded', 'false');
    const owner = trigger.parentElement;
    if (!owner) return;
    for (const surface of owner.querySelectorAll<HTMLElement>('[role="menu"], [role="dialog"]')) {
      surface.hidden = true;
    }
    if (trigger.classList.contains('brand-button')) trigger.classList.remove('brand-button--open');
  };

  const onTransientPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    loggerPage.dismissSourceIntegrityNotice(target);
    for (const trigger of app.querySelectorAll<HTMLElement>('[aria-haspopup][aria-expanded="true"]')) {
      const owner = trigger.parentElement;
      if (!owner || owner.contains(target)) continue;
      closeTransientSurface(trigger);
    }
    for (const details of app.querySelectorAll<HTMLDetailsElement>('details[open]')) {
      if (details.contains(target)) continue;
      const transient = details.classList.contains('timeline-maintenance-menu')
        || details.querySelector(':scope > [class*="popover"]') !== null;
      if (transient) details.open = false;
    }
  };
  document.addEventListener('pointerdown', onTransientPointerDown, true);

  loggerPage.onChannelPerformance((run) => {
    performanceDiagnostics.recordChannel({
      channelName: run.channelName,
      phase: run.phase,
      startSampleIndex: run.startSampleIndex,
      requestedSampleCount: run.requestedSampleCount,
      totalMs: run.totalMs,
      readDecodeMs: run.readDecodeMs,
      scaleMs: run.scaleMs,
      renderMs: run.renderMs,
      statisticsMs: run.statisticsMs,
      applyMs: run.applyMs,
      readoutMs: run.readoutMs,
      cursorMs: run.cursorMs,
      envelopeMs: run.envelopeMs,
      drawSetupMs: run.drawSetupMs,
      drawTraceMs: run.drawTraceMs,
      drawOverlayMs: run.drawOverlayMs,
      drawRemainderMs: run.drawRemainderMs,
      sampleCount: run.sampleCount,
      batchSize: run.batchSize,
      cacheHit: run.cacheHit,
      physicalReadCount: run.physicalReadCount,
      physicalBytesRead: run.physicalBytesRead,
      physicalReadMs: run.physicalReadMs,
      persistentLookupMs: run.persistentLookupMs,
      persistentRangeBuildMs: run.persistentRangeBuildMs,
      delegatedSourceMs: run.delegatedSourceMs,
      sidecarManifestMs: run.sidecarManifestMs,
      sidecarFileOpenAggregateMs: run.sidecarFileOpenAggregateMs,
      sidecarBlobReadAggregateMs: run.sidecarBlobReadAggregateMs,
      sidecarDecodeAggregateMs: run.sidecarDecodeAggregateMs,
      sidecarRangeBuildMs: run.sidecarRangeBuildMs,
      sidecarReadPath: run.sidecarReadPath,
    });
  });

  loggerPage.onWorkspaceRestorePerformance((run) => {
    performanceDiagnostics.recordWorkspaceRestore(run);
  });

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.mlg,application/octet-stream';
  fileInput.hidden = true;
  fileInput.setAttribute('aria-label', 'Open MLG log');

  const iniInput = document.createElement('input');
  iniInput.type = 'file';
  iniInput.accept = '.ini,text/plain';
  iniInput.hidden = true;
  iniInput.setAttribute('aria-label', 'Load TunerStudio INI');

  const msqInput = document.createElement('input');
  msqInput.type = 'file';
  msqInput.accept = '.msq,.xml,text/xml,application/xml,text/plain';
  msqInput.hidden = true;
  msqInput.setAttribute('aria-label', 'Load TunerStudio MSQ');

  const brandButton = header.querySelector<HTMLButtonElement>('.brand-button');
  const brandMenu = header.querySelector<HTMLElement>('.global-switch-menu');
  const loadDataButton = header.querySelector<HTMLButtonElement>('.load-data-button');
  const loadDataMenu = header.querySelector<HTMLElement>('.load-data-menu');
  const openButton = header.querySelector<HTMLButtonElement>('.open-log');
  const loadIniButton = header.querySelector<HTMLButtonElement>('.load-ini');
  const loadMsqButton = header.querySelector<HTMLButtonElement>('.load-msq');
  const loadedLog = header.querySelector<HTMLElement>('.loaded-log strong');
  const appStatus = footer.querySelector<HTMLElement>('.app-status');
  const parserStatus = footer.querySelector<HTMLElement>('.parser-status');
  const msqNotice=document.createElement('aside');msqNotice.className='msq-external-notice';msqNotice.hidden=true;msqNotice.setAttribute('role','alert');
  const msqNoticeText=document.createElement('span'),msqReview=document.createElement('button'),msqDismiss=document.createElement('button');
  msqReview.type='button';msqReview.textContent='Review in VE Analyzer';msqDismiss.type='button';msqDismiss.textContent='Dismiss';
  msqNotice.append(msqNoticeText,msqReview,msqDismiss);
  msqReview.addEventListener('click',()=>{analyzerPage.openVeMsqSaveReview();if(activeMode!=='analyzer')setEpicScopeMode('analyzer','user');msqNotice.hidden=true;});
  msqDismiss.addEventListener('click',()=>{msqNotice.hidden=true;});

  const modeChip = header.querySelector<HTMLElement>('.mode-chip');
  const modeChoices = [...header.querySelectorAll<HTMLButtonElement>('[data-epicscope-mode]')];
  const settingsButton = header.querySelector<HTMLButtonElement>('.settings-button');
  const settingsPopover = header.querySelector<HTMLElement>('.settings-popover');
  const playbackSpeed = header.querySelector<HTMLSelectElement>('.setting-playback-speed');
  const samplePoints = header.querySelector<HTMLInputElement>('.setting-sample-points');
  const overviewTraces = header.querySelector<HTMLInputElement>('.setting-overview-traces');
  const performanceVisible = header.querySelector<HTMLInputElement>('.setting-performance');
  const undoButton = header.querySelector<HTMLButtonElement>('.workspace-undo');
  const redoButton = header.querySelector<HTMLButtonElement>('.workspace-redo');
  const unloadIniButton = header.querySelector<HTMLButtonElement>('.setting-unload-ini');
  const iniStatus = header.querySelector<HTMLElement>('.settings-ini-status');
  const forgetWorkspaceButton = header.querySelector<HTMLButtonElement>('.setting-forget-workspace');
  const persistenceStatus = header.querySelector<HTMLElement>('.settings-persistence-status');
  const clearChannelCacheButton = header.querySelector<HTMLButtonElement>('.setting-clear-channel-cache');
  const channelCacheStatus = header.querySelector<HTMLElement>('.settings-channel-cache-status');

  if (!brandButton || !brandMenu || !loadDataButton || !loadDataMenu || !openButton || !loadIniButton || !loadMsqButton || !loadedLog || !appStatus || !parserStatus || !modeChip || !settingsButton || !settingsPopover || !playbackSpeed || !samplePoints || !overviewTraces || !performanceVisible || !undoButton || !redoButton || !unloadIniButton || !iniStatus || !forgetWorkspaceButton || !persistenceStatus || !clearChannelCacheButton || !channelCacheStatus) {
    throw new Error('EpicScope application shell structure is incomplete.');
  }
  modeChip.dataset.loggerSource = 'recorded';

  clearChannelCacheButton.addEventListener('click', () => {
    clearChannelCacheButton.disabled = true;
    channelCacheStatus.textContent = 'Clearing decoded channel cache…';
    void clearPersistentChannelCache().then(() => {
      channelCacheStatus.textContent = 'Decoded channel cache cleared.';
      appStatus.textContent = 'Channel cache cleared';
    }).catch((error: unknown) => {
      channelCacheStatus.textContent = `Unable to clear cache: ${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => {
      clearChannelCacheButton.disabled = false;
    });
  });

  type SourceLoadState = 'idle' | 'loading' | 'success' | 'restored' | 'issue';

  const closeBugReport = (): void => {
    diagnosticExport?.abort();
    bugReportPopover.hidden = true;
    bugReportButton.setAttribute('aria-expanded', 'false');
  };

  bugReportButton.addEventListener('click', (event) => {
    event.stopPropagation();
    const nextOpen = bugReportPopover.hidden;
    if (nextOpen) refreshBugReport();
    else diagnosticExport?.abort();
    bugReportPopover.hidden = !nextOpen;
    bugReportButton.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen) diagnosticsView.element.querySelector('select')?.focus();
  });
  bugReportPopover.addEventListener('click', (event) => event.stopPropagation());
  bugReportPopover.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeBugReport(); bugReportButton.focus(); } });
  bugReportPopover.querySelector<HTMLButtonElement>('.bug-report-close')?.addEventListener('click', closeBugReport);
  bugReportPopover.querySelector<HTMLButtonElement>('.bug-report-footer-close')?.addEventListener('click', closeBugReport);

  bugReportPopover.querySelector<HTMLButtonElement>('.bug-report-copy')?.addEventListener('click', () => {
    const report = diagnosticsView.getCapture()?.reportText ?? '';
    void (navigator.clipboard?.writeText ? navigator.clipboard.writeText(report) : Promise.reject(new Error('Clipboard unavailable'))).then(() => {
      appStatus.textContent = 'Bug report copied';
    }).catch(() => {
      diagnosticsView.showLens('Export report');
      const textArea = bugReportPopover.querySelector<HTMLTextAreaElement>('.bug-report-text');
      if (textArea) {
        textArea.value = report;
        textArea.focus();
        textArea.select();
      }
    });
  });

  bugReportPopover.querySelector<HTMLButtonElement>('.bug-report-export')?.addEventListener('click', () => {
    const report = diagnosticsView.getCapture()?.reportText ?? '';
    const blob = new Blob([report], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `EpicScope-bug-report-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  });

  bugReportPopover.querySelector<HTMLButtonElement>('.diagnostics-export-bundle')?.addEventListener('click', async () => {
    const capture = diagnosticsView.getCapture(); if (!capture || diagnosticExport) return;
    const operation = new AbortController(); diagnosticExport = operation;
    const button = bugReportPopover.querySelector<HTMLButtonElement>('.diagnostics-export-bundle')!;
    const status = bugReportPopover.querySelector<HTMLElement>('.diagnostics-export-status')!;
    button.disabled = true; status.textContent = 'Preparing local bundle… Close Diagnostics to cancel.';
    let url: string | undefined;
    try {
      const blob = await buildDiagnosticsBundle(capture, operation.signal);
      if (operation.signal.aborted) return;
      url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url;
      link.download = `EpicScope-diagnostics-${capture.capturedAt.replace(/[:.]/g, '-')}.zip`;
      link.click(); status.textContent = 'Diagnostic ZIP exported. Contains full local snapshot, independent of filters.';
    } catch (error) { status.textContent = operation.signal.aborted ? 'Export cancelled.' : `Export failed: ${error instanceof Error ? error.message : 'Unable to create bundle'}`; }
    finally { if (url) URL.revokeObjectURL(url); diagnosticExport = undefined; button.disabled = false; }
  });

  const setSourceLoadState = (
    button: HTMLButtonElement,
    state: SourceLoadState,
    title: string,
  ): void => {
    button.dataset.loadState = state;
    button.title = title;
  };

  const hasWarningOrError = (
    diagnostics: readonly { readonly severity: 'info' | 'warning' | 'error' }[],
  ): boolean => diagnostics.some(
    (diagnostic) => diagnostic.severity === 'warning' || diagnostic.severity === 'error',
  );

  let restoringWorkspaceHistory = false;
  const workspaceStorage = createWorkspaceLocalStorageAdapter(undefined, recorder);
  const applicationWorkspaceStorage = createApplicationWorkspaceLocalStorageAdapter(undefined, recorder);
  const iniCatalogStorage = createIniCatalogLocalStorageAdapter(undefined, recorder);
  let activeWorkspaceSource: LogSourceIdentity | undefined;
  let activeIniCatalog: ChannelCatalog | undefined;
  let activeIniWriteCatalog: IniMsqWriteCatalog | undefined;
  let activeIniTableDefinitions: readonly IniTableEditorDefinition[] = [];
  let activeIniSourceName: string | undefined;
  let activeIniBinding: BoundChannelCatalog | undefined;
  let activeTuneModel: TuneModel | undefined;
  let activeTuneSourceName: string | undefined;
  let currentRawLog: {
    summary: ImportedLogSummary;
    recordCount: number;
    channelData: NumericChannelDataSource;
  } | undefined;
  let workspaceSaveTimer: number | undefined;
  let applicationWorkspaceSaveTimer: number | undefined;
  let workspacePersistenceBlocked = false;
  let applicationWorkspacePersistenceBlocked = false;
  let reusableWorkspacePersistenceSuspended = false;
  let shimCatalogActive = false;

  const captureCurrentDiagnostics = () => {
    const snapshot = loggerPage.getRuntimeDiagnosticSnapshot();
    const source = currentRawLog?.summary.source;
    const bindingMetrics = activeIniBinding?.metrics;
    return captureDiagnostics({ recorder, sessionId: observability.sessionId,
      performance: performanceDiagnostics.captureEvidence(),
      parserReport: loggerPage.getParserDiagnosticsReport(), parserDiagnostics: loggerPage.getParserDiagnosticsEvidence(),
      persistence: persistence.snapshot(),
      current: {
        snapshot, workspaceState: loggerPage.getWorkspaceState(),
        source: {
          logLoaded: currentRawLog !== undefined,
          ...(source ? {
            logName: source.displayName,
            logSizeBytes: source.sizeBytes,
          } : {}),
          recordCount: currentRawLog?.recordCount ?? 0,
          logChannelCount: currentRawLog?.summary.channels.length ?? 0,
          dataSourceSamples: currentRawLog?.channelData.sampleCount ?? 0,
          iniLoaded: activeIniCatalog !== undefined,
          ...(activeIniSourceName ? { iniSourceName: activeIniSourceName } : {}),
          iniCatalogEntries: activeIniCatalog?.entries.length ?? 0,
          bindingActive: activeIniBinding !== undefined,
          ...(bindingMetrics ? {
            bindingMetrics: {
              boundChannelCount: bindingMetrics.boundChannelCount,
              knownNoDataCount: bindingMetrics.knownNoDataCount,
              logOnlyCount: bindingMetrics.logOnlyCount,
              ambiguousLogChannelCount: bindingMetrics.ambiguousLogChannelCount,
            },
          } : {}),
        },
        application: {
          generatedAtIso: new Date().toISOString(),
          url: location.href,
          userAgent: navigator.userAgent,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          documentVisibility: document.visibilityState,
          online: navigator.onLine,
          ...(navigator.hardwareConcurrency ? { hardwareConcurrency: navigator.hardwareConcurrency } : {}),
          appStatus: appStatus.textContent ?? '',
          parserStatus: parserStatus.textContent ?? '',
          openLogState: openButton.dataset.loadState ?? '—',
          openLogTitle: openButton.title,
          loadIniState: loadIniButton.dataset.loadState ?? '—',
          loadIniTitle: loadIniButton.title,
        },
      },
    });
  };

  const refreshBugReport = (): void => {
    diagnosticExport?.abort();
    const report = captureCurrentDiagnostics();
    diagnosticsView.setCapture(report.capture);
    const textArea = bugReportPopover.querySelector<HTMLTextAreaElement>('.bug-report-text');
    const health = bugReportPopover.querySelector<HTMLElement>('.bug-report-health');
    if (textArea) textArea.value = report.text;
    if (health) {
      health.textContent = report.issueCount > 0
        ? `${report.issueCount} runtime issue${report.issueCount === 1 ? '' : 's'} detected`
        : 'No obvious runtime-state inconsistency detected';
      health.dataset.state = report.issueCount > 0 ? 'issue' : 'ok';
    }
  };

  const refreshBugReportButtonStatus = (): void => {
    const snapshot = loggerPage.getRuntimeDiagnosticSnapshot();
    const { issues, warnings } = projectCurrentHealth(snapshot, {
      logLoaded: currentRawLog !== undefined,
      iniLoaded: activeIniCatalog !== undefined,
      bindingActive: activeIniBinding !== undefined,
      runtimeErrorCount: runtimeErrorCount(recorder),
    });
    const status = bugReportButton.querySelector<HTMLElement>('.bug-report-status');
    const state = issues.length > 0 ? 'issue' : warnings.length > 0 ? 'warning' : 'ok';
    bugReportButton.dataset.reportState = state;
    if (status) status.textContent = issues.length > 0 ? String(issues.length) : warnings.length > 0 ? String(warnings.length) : '✓';
    bugReportButton.title = issues.length > 0
      ? `Report · ${issues.length} issue${issues.length === 1 ? '' : 's'}${warnings.length ? ` · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`
      : warnings.length > 0
        ? `Report · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}`
        : 'Report · runtime health OK';
  };
  refreshBugReportButtonStatus();
  diagnosticHealthTimer = window.setInterval(refreshBugReportButtonStatus, 750);

  const setPersistenceStatus = (message: string): void => {
    persistenceStatus.textContent = message;
  };

  const catalogDefinitions = (catalog: ChannelCatalog): ChannelDefinition[] =>
    catalog.entries.map((entry) => ({
      id: `ini:${entry.logicalKey}`,
      sourceName: entry.sourceName,
      displayName: entry.displayName,
      valueType: entry.valueType,
      ...(entry.unit ? { unit: entry.unit } : {}),
      ...(entry.precision !== undefined ? { precision: entry.precision } : {}),
    }));

  const bindLogToActiveIni = (
    summary: ImportedLogSummary,
    channelData: NumericChannelDataSource,
  ): {
    readonly summary: ImportedLogSummary;
    readonly channelData: NumericChannelDataSource;
    readonly binding: BoundChannelCatalog | undefined;
  } => {
    if (!activeIniCatalog) {
      return { summary, channelData, binding: undefined };
    }

    const started = globalThis.performance?.now() ?? Date.now();
    const binding = bindChannelCatalogToLog(activeIniCatalog, summary.channels, channelData);
    activeIniBinding = binding;
    const totalMs = (globalThis.performance?.now() ?? Date.now()) - started;

    performanceDiagnostics.recordBinding({
      totalMs,
      ...binding.metrics,
    });

    return {
      summary: {
        ...summary,
        channels: binding.channels,
      },
      channelData: binding.dataSource,
      binding,
    };
  };

  const remapWorkspaceToRawLogIds = (
    state: WebWorkspaceState,
    binding: BoundChannelCatalog | undefined,
  ): WebWorkspaceState => {
    if (!binding) return state;
    return {
      ...state,
      logger: {
        ...state.logger,
        workspaces: state.logger.workspaces.map((workspace) => {
          const remap = (channelId: string): string =>
            binding.logicalToSourceChannelId.get(channelId) ?? channelId;
          return {
            ...workspace,
            channelIds: workspace.channelIds.map(remap),
            ...(workspace.panes
              ? {
                  panes: workspace.panes.map((pane) => ({
                    ...pane,
                    channelIds: pane.channelIds.map(remap),
                  })),
                }
              : {}),
          };
        }),
        inspector: {
          ...state.logger.inspector,
          favoriteChannelIds: state.logger.inspector.favoriteChannelIds.map(
            (channelId) => binding.logicalToSourceChannelId.get(channelId) ?? channelId,
          ),
          recentChannelIds: state.logger.inspector.recentChannelIds.map(
            (channelId) => binding.logicalToSourceChannelId.get(channelId) ?? channelId,
          ),
        },
      },
    };
  };

  const captureWorkspaceState = (): WebWorkspaceState => ({
    logger: loggerPage.getWorkspaceState(),
    settings: {
      playbackSpeed: Number(playbackSpeed.value),
      highZoomSamplePointsVisible: samplePoints.checked,
      timelineOverviewTracesVisible: overviewTraces.checked,
      performanceDiagnosticsVisible: performanceVisible.checked,
    },
  });

  const scheduleWorkspaceSave = (): void => {
    if (restoringWorkspaceHistory) return;

    if (!applicationWorkspacePersistenceBlocked && !reusableWorkspacePersistenceSuspended) {
      if (applicationWorkspaceSaveTimer !== undefined) {
        window.clearTimeout(applicationWorkspaceSaveTimer);
      }
      applicationWorkspaceSaveTimer = window.setTimeout(() => {
        applicationWorkspaceSaveTimer = undefined;
        if (applicationWorkspacePersistenceBlocked) return;
        try {
          applicationWorkspaceStorage.save(captureWorkspaceState());
          setPersistenceStatus(
            activeWorkspaceSource
              ? `Workspace structure saved · log view saved for ${activeWorkspaceSource.displayName}.`
              : 'Workspace structure saved locally.',
          );
        } catch (error) {
          applicationWorkspacePersistenceBlocked = true;
          setPersistenceStatus(
            error instanceof Error
              ? `Application workspace save unavailable: ${error.message}`
              : 'Application workspace save unavailable.',
          );
        }
      }, 250);
    }

    if (!activeWorkspaceSource || workspacePersistenceBlocked) return;
    if (workspaceSaveTimer !== undefined) window.clearTimeout(workspaceSaveTimer);
    workspaceSaveTimer = window.setTimeout(() => {
      workspaceSaveTimer = undefined;
      if (!activeWorkspaceSource || workspacePersistenceBlocked) return;
      try {
        workspaceStorage.save(activeWorkspaceSource, captureWorkspaceState());
        setPersistenceStatus(
          `Workspace structure saved · log view saved for ${activeWorkspaceSource.displayName}.`,
        );
        forgetWorkspaceButton.disabled = false;
      } catch (error) {
        workspacePersistenceBlocked = true;
        setPersistenceStatus(
          error instanceof Error
            ? `Log-specific save unavailable: ${error.message}`
            : 'Log-specific save unavailable.',
        );
      }
    }, 250);
  };

  const loadPersistedWorkspace = async (source: LogSourceIdentity): Promise<boolean> => {
    activeWorkspaceSource = source;
    workspacePersistenceBlocked = false;
    forgetWorkspaceButton.disabled = true;
    setPersistenceStatus('Checking for a saved workspace…');

    try {
      const persisted = workspaceStorage.load(source);
      if (!persisted) {
        setPersistenceStatus(`Using reusable workspace structure · no saved log view yet for ${source.displayName}.`);
        return false;
      }
      const currentApplication = captureWorkspaceState();
      const migratedApplication = activeIniBinding
        ? migrateReusableChannelAssignmentsFromLog(
            currentApplication,
            persisted.workspace,
            activeIniBinding.sourceToLogicalChannelId,
          )
        : currentApplication;
      const merged = mergeLogSpecificWorkspaceState(
        migratedApplication,
        persisted.workspace,
      );
      await restoreWorkspaceSnapshot(merged);
      if (activeWorkspaceSource !== source) return false;

      if (activeIniBinding && !reusableWorkspacePersistenceSuspended) {
        try {
          applicationWorkspaceStorage.save(captureWorkspaceState());
        } catch (error) {
          setPersistenceStatus(
            error instanceof Error
              ? `Workspace restored, but stable channel migration could not be saved: ${error.message}`
              : 'Workspace restored, but stable channel migration could not be saved.',
          );
        }
      }

      setPersistenceStatus(
        persisted.timePolicyFingerprint !== source.timePolicyFingerprint
          ? `Backed up and reset saved time scopes for ${source.displayName} after a clock change.`
          : `Restored log-specific navigation for ${source.displayName} · reusable layout/channels preserved.`,
      );
      forgetWorkspaceButton.disabled = false;
      return true;
    } catch (error) {
      workspacePersistenceBlocked = true;
      forgetWorkspaceButton.disabled = false;
      if (error instanceof PersistenceFormatError) {
        setPersistenceStatus(`Saved workspace not restored: ${error.message}`);
      } else {
        setPersistenceStatus(
          error instanceof Error
            ? `Saved workspace not restored: ${error.message}`
            : 'Saved workspace could not be restored.',
        );
      }
      return false;
    }
  };

  const cloneWorkspaceState = (state: WebWorkspaceState): WebWorkspaceState =>
    structuredClone(state);

  const workspaceStatesEqual = (left: WebWorkspaceState, right: WebWorkspaceState): boolean =>
    JSON.stringify(left) === JSON.stringify(right);

  const workspaceHistory = createWorkspaceHistory<WebWorkspaceState>(
    cloneWorkspaceState,
    workspaceStatesEqual,
    80,
  );

  const refreshUndoRedo = (): void => {
    undoButton.disabled = !workspaceHistory.canUndo();
    redoButton.disabled = !workspaceHistory.canRedo();
  };

  const pushWorkspaceHistory = (): void => {
    if (restoringWorkspaceHistory) return;
    workspaceHistory.push(captureWorkspaceState());
    refreshUndoRedo();
    scheduleWorkspaceSave();
  };

  const resetWorkspaceHistory = (): void => {
    workspaceHistory.reset(captureWorkspaceState());
    refreshUndoRedo();
  };

  const restoreWorkspaceSnapshot = async (state: WebWorkspaceState): Promise<void> => {
    const operation = observability.beginOperation({ subsystem: 'workspace', component: 'shell-restore', name: 'workspace.restore', origin: 'programmatic', metadata: { workspaces: state.logger.workspaces.length } });
    restoringWorkspaceHistory = true;
    try {
      playbackSpeed.value = String(state.settings.playbackSpeed);
      samplePoints.checked = state.settings.highZoomSamplePointsVisible;
      overviewTraces.checked = state.settings.timelineOverviewTracesVisible;
      performanceVisible.checked = state.settings.performanceDiagnosticsVisible;

      loggerPage.setPlaybackSpeed(state.settings.playbackSpeed);
      loggerPage.setHighZoomSamplePointsVisible(state.settings.highZoomSamplePointsVisible);
      loggerPage.setTimelineOverviewTracesVisible(state.settings.timelineOverviewTracesVisible);
      performanceDiagnostics.element.hidden = !state.settings.performanceDiagnosticsVisible;
      await loggerPage.restoreWorkspaceState(state.logger);
    } catch (error) {
      operation?.finish('failure', 'workspace-restore-failed');
      throw error;
    } finally {
      restoringWorkspaceHistory = false;
      refreshUndoRedo();
      if (operation?.outcome === undefined) operation?.finish('success');
    }
  };

  const closeSettings = (): void => {
    settingsPopover.hidden = true;
    settingsButton.setAttribute('aria-expanded', 'false');
  };

  settingsButton.addEventListener('click', (event) => {
    event.stopPropagation();
    const nextOpen = settingsPopover.hidden;
    settingsPopover.hidden = !nextOpen;
    settingsButton.setAttribute('aria-expanded', String(nextOpen));
  });
  settingsPopover.addEventListener('click', (event) => event.stopPropagation());

  playbackSpeed.addEventListener('change', () => {
    const speed = Number(playbackSpeed.value);
    if (Number.isFinite(speed) && speed > 0) {
      loggerPage.setPlaybackSpeed(speed);
      pushWorkspaceHistory();
    }
  });

  samplePoints.addEventListener('change', () => {
    loggerPage.setHighZoomSamplePointsVisible(samplePoints.checked);
    pushWorkspaceHistory();
  });

  overviewTraces.addEventListener('change', () => {
    loggerPage.setTimelineOverviewTracesVisible(overviewTraces.checked);
    pushWorkspaceHistory();
  });

  performanceVisible.addEventListener('change', () => {
    performanceDiagnostics.element.hidden = !performanceVisible.checked;
    pushWorkspaceHistory();
  });

  undoButton.addEventListener('click', () => {
    const state = workspaceHistory.undo();
    if (state) void restoreWorkspaceSnapshot(state);
  });

  redoButton.addEventListener('click', () => {
    const state = workspaceHistory.redo();
    if (state) void restoreWorkspaceSnapshot(state);
  });

  forgetWorkspaceButton.addEventListener('click', () => {
    if (!activeWorkspaceSource) return;
    if (workspaceSaveTimer !== undefined) {
      window.clearTimeout(workspaceSaveTimer);
      workspaceSaveTimer = undefined;
    }
    try {
      workspaceStorage.remove(activeWorkspaceSource);
      workspacePersistenceBlocked = false;
      forgetWorkspaceButton.disabled = true;
      setPersistenceStatus(`Saved workspace forgotten for ${activeWorkspaceSource.displayName}.`);
    } catch (error) {
      setPersistenceStatus(
        error instanceof Error
          ? `Could not forget saved workspace: ${error.message}`
          : 'Could not forget saved workspace.',
      );
    }
  });

  loggerPage.onWorkspaceMutation(pushWorkspaceHistory);

  const closeBrandMenu = (): void => {
    brandMenu.hidden = true;
    brandButton.classList.remove('brand-button--open');
    brandButton.setAttribute('aria-expanded', 'false');
  };

  type EpicScopeMode = 'logger' | 'analyzer' | 'histogram';
  const identities = new WeakMap<object, string>();
  let nextIdentity = 0;
  const diagnosticIdentity = (value: object | undefined): string => {
    if (!value) return 'none';
    let id = identities.get(value);
    if (!id) { id = `object:${++nextIdentity}`; identities.set(value, id); }
    return id;
  };
  let previousFingerprint = '';
  let previousSource = 'none';
  let previousTune = 'none';
  const observeAcceptedInputs = (): void => {
    try {
      const source = loggerPage.getAnalysisSourceState();
      const sourceId = diagnosticIdentity(source.identity);
      const tuneId = diagnosticIdentity(activeTuneModel);
      const catalogId = diagnosticIdentity(activeIniCatalog);
      // These are owner-provided revisions and opaque reference tags, not new domain revisions.
      const fingerprint = `${sourceId}/${source.revision}/${source.sampleCount}/${tuneId}/${catalogId}/${source.aTimeMs ?? '-'}/${source.bTimeMs ?? '-'}`;
      if (fingerprint === previousFingerprint) return;
      recorder.record({ recordKind: 'snapshot', subsystem: 'application', component: 'inputs', name: 'analysis.context.changed', origin: 'programmatic', activeView: activeMode,
        sourceIdentity: sourceId, sourceRevision: source.revision, tuneIdentity: tuneId, semanticFingerprint: fingerprint,
        metadata: { sampleCount: source.sampleCount, catalogIdentity: catalogId, aTimeMs: source.aTimeMs ?? null, bTimeMs: source.bTimeMs ?? null },
      });
      if (sourceId !== previousSource) recorder.record({ recordKind: 'event', subsystem: 'application', component: 'source', name: 'source.accepted.changed', origin: 'programmatic', priority: 'critical', sourceIdentity: sourceId, sourceRevision: source.revision });
      if (tuneId !== previousTune) recorder.record({ recordKind: 'event', subsystem: 'application', component: 'tune', name: 'tune.accepted.changed', origin: 'programmatic', priority: 'critical', tuneIdentity: tuneId });
      previousFingerprint = fingerprint; previousSource = sourceId; previousTune = tuneId;
    } catch {
      recorder.record({ recordKind: 'event', subsystem: 'observability', component: 'inputs', name: 'observability.producer.failed', origin: 'system', severity: 'warning' });
    }
  };
  // Publish accepted inputs only to the visible consumer. Hidden domains receive
  // the latest shell/Logger state on entry through the same path.
  const publishAnalysisInputs = (change: 'context' | 'tune' = 'context'): void => {
    observeAcceptedInputs();
    if (change === 'tune' && activeMode !== 'analyzer') {
      analyzerPage.setTuneModel(activeTuneModel, activeTuneSourceName);
    }
    if (activeMode === 'analyzer') {
      if (change !== 'tune') {
        const loggerContext = loggerPage.getAnalysisContext();
        analyzerPage.setContext({
          ...loggerContext,
          setAnalysisRange: (request) => {
            if (!loggerContext.setAnalysisRange?.(request)) return false;
            publishAnalysisInputs();
            return true;
          },
          openSamplesInLogger: (request) => {
            loggerPage.focusAnalysisTimes(request.timeMs);
            appStatus.textContent = `Logger · ${request.label} · ${request.sampleIndices.length.toLocaleString()} evidence point${request.sampleIndices.length === 1 ? '' : 's'}`;
            setEpicScopeMode('logger');
          },
          openRangeInLogger: (request) => {
            loggerPage.focusAnalysisRange(request.startMs, request.endMs);
            appStatus.textContent = `Logger · ${request.label}`;
            setEpicScopeMode('logger');
          },
        });
      }
      analyzerPage.setTuneModel(activeTuneModel, activeTuneSourceName);
      if (change !== 'tune') analyzerPage.setActive(true);
      analyzerPage.refresh();
    } else if (activeMode === 'histogram') {
      if (change === 'tune') {
        histogramPage.setTuneModel(activeTuneModel, activeTuneSourceName);
        return;
      }
      histogramPage.setContext({
        ...loggerPage.getAnalysisContext(),
        tuneTableDefinitions: activeIniTableDefinitions,
        ...(activeTuneModel ? { tuneModel: activeTuneModel } : {}),
        ...(activeTuneSourceName ? { tuneSourceName: activeTuneSourceName } : {}),
        openSamplesInLogger: (request) => {
          loggerPage.focusAnalysisTimes(request.timeMs);
          appStatus.textContent = `Logger · ${request.label} · ${request.sampleIndices.length.toLocaleString()} hits`;
          setEpicScopeMode('logger');
        },
      });
      histogramPage.refresh();
    }
  };
  const setEpicScopeMode = (mode: EpicScopeMode, origin: Origin = 'programmatic'): void => {
    if (mode !== activeMode) {
      recorder.record({ recordKind: 'event', subsystem: 'navigation', component: 'shell', name: 'navigation.mode.changed', origin, activeView: mode, metadata: { previous: activeMode, next: mode } });
      for (const view of ['logger', 'analyzer', 'histogram']) recorder.record({ recordKind: 'event', subsystem: 'navigation', component: 'shell', name: 'page.visibility.changed', origin, activeView: view, visibility: view === mode ? 'active' : 'hidden' });
    }
    activeMode = mode;
    const loggerActive = mode === 'logger';
    const analyzerActive = mode === 'analyzer';
    const histogramActive = mode === 'histogram';
    if(!loggerActive){loggerPage.clearHoverInspection();loggerPage.cancelNavigationGesture();}
    loggerPage.element.hidden = !loggerActive;
    if (loggerActive) loggerPage.refreshAnalysisRangeStatistics();
    analyzerPage.setActive(false);
    analyzerPage.element.hidden = !analyzerActive;
    histogramPage.element.hidden = !histogramActive;
    graphSelectorSlot.hidden = !loggerActive;
    analyzerSelectorSlot.hidden = !analyzerActive;
    histogramSelectorSlot.hidden = !histogramActive;
    loggerToolsSlot.hidden = !loggerActive;
    undoButton.hidden = !loggerActive;
    redoButton.hidden = !loggerActive;
    const loggerSource = modeChip.dataset.loggerSource;
    modeChip.textContent = loggerActive
      ? loggerSource === 'shim'
        ? 'CAPTURE · SHIM'
        : loggerSource === 'shim-live'
          ? 'LIVE · SHIM'
          : 'RECORDED'
      : analyzerActive ? 'ANALYZER' : 'HISTOGRAM';

    for (const choice of modeChoices) {
      const choiceMode = choice.dataset.epicscopeMode;
      const selected = choiceMode === mode;
      choice.classList.toggle('global-module-choice--active', selected);
      choice.setAttribute('aria-current', selected ? 'page' : 'false');
      const state = choice.querySelector<HTMLElement>('.module-state');
      if (state) state.textContent = selected ? 'Active' : 'Available';
    }

    publishAnalysisInputs();
    closeBrandMenu();
  };

  loggerPage.onAnalyzeRange(() => {
    setEpicScopeMode('analyzer');
    analyzerPage.openRangeCompareScope('ab');
    appStatus.textContent = 'Analyzer · Current A/B';
  });

  const closeLoadDataMenu = (): void => {
    loadDataMenu.hidden = true;
    loadDataButton.setAttribute('aria-expanded', 'false');
  };

  loadDataButton.addEventListener('click', (event) => {
    event.stopPropagation();
    const nextOpen = loadDataMenu.hidden;
    loadDataMenu.hidden = !nextOpen;
    loadDataButton.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen) {
      closeBrandMenu();
      closeSettings();
    }
  });
  loadDataMenu.addEventListener('click', (event) => event.stopPropagation());

  brandButton.addEventListener('click', (event) => {
    event.stopPropagation();
    const nextOpen = brandMenu.hidden === true;
    brandMenu.hidden = !nextOpen;
    brandButton.classList.toggle('brand-button--open', nextOpen);
    brandButton.setAttribute('aria-expanded', String(nextOpen));
  });
  brandMenu.addEventListener('click', (event) => {
    event.stopPropagation();
    const target = event.target;
    if (!(target instanceof Element)) return;
    const choice = target.closest<HTMLButtonElement>('[data-epicscope-mode]');
    const mode = choice?.dataset.epicscopeMode;
    if (mode === 'logger' || mode === 'analyzer' || mode === 'histogram') setEpicScopeMode(mode, event.isTrusted ? 'user' : 'programmatic');
  });
  document.addEventListener('click', () => {
    closeBrandMenu();
    closeLoadDataMenu();
    closeSettings();
  });

  openButton.addEventListener('click', () => {
    closeLoadDataMenu();
    if (activeMode !== 'logger') setEpicScopeMode('logger');
    fileInput.click();
  });
  loadIniButton.addEventListener('click', () => {
    if(msqSave?.busy)return;
    closeLoadDataMenu();
    iniInput.click();
  });
  loadMsqButton.addEventListener('click', () => {
    if(msqSave?.busy)return;
    closeLoadDataMenu();
    const picker = msqFilePicker();
    if (picker) void msqDocuments.choose(picker);
    else msqInput.click();
  });

  unloadIniButton.addEventListener('click', () => {
    if(msqSave?.busy)return;
    if (!activeIniCatalog) return;

    const unloadedSourceName = activeIniSourceName ?? 'INI';
    const stableWorkspaceBeforeUnload = captureWorkspaceState();

    try {
      applicationWorkspaceStorage.save(stableWorkspaceBeforeUnload);
    } catch (error) {
      setPersistenceStatus(
        error instanceof Error
          ? `INI unloaded, but reusable workspace could not be preserved: ${error.message}`
          : 'INI unloaded, but reusable workspace could not be preserved.',
      );
    }

    reusableWorkspacePersistenceSuspended = true;
    const rawWorkspaceForOpenLog = remapWorkspaceToRawLogIds(
      stableWorkspaceBeforeUnload,
      activeIniBinding,
    );

    try {
      iniCatalogStorage.remove();
    } catch (error) {
      setPersistenceStatus(
        error instanceof Error
          ? `INI catalog unloaded, but saved catalog could not be removed: ${error.message}`
          : 'INI catalog unloaded, but saved catalog could not be removed.',
      );
    }

    analyzerPage.setActive(false);
    activeIniCatalog = undefined;activeIniWriteCatalog=undefined;msqSave?.setCatalog(undefined);
    activeIniTableDefinitions = [];
    saveIniTableEditorDefinitions(activeIniTableDefinitions, recorder);
    activeIniSourceName = undefined;
    activeIniBinding = undefined;
    if (!shimCatalogActive) loggerPage.clearChannelCatalog();

    setSourceLoadState(
      loadIniButton,
      'idle',
      'No INI catalog loaded. Load an INI to rebuild the channel catalog.',
    );
    unloadIniButton.disabled = true;
    iniStatus.textContent = 'No INI catalog loaded.';

    let workspaceRestore: Promise<void>;
    if (currentRawLog) {
      loggerPage.setLog(
        currentRawLog.summary,
        currentRawLog.recordCount,
        currentRawLog.channelData,
      );
      workspaceRestore = restoreWorkspaceSnapshot(rawWorkspaceForOpenLog);
      parserStatus.textContent =
        `LOG-MLG · ${currentRawLog.summary.channels.length.toLocaleString()} raw log channels · INI unloaded`;
      appStatus.textContent = `${unloadedSourceName} unloaded · raw log channels active`;
    } else {
      workspaceRestore = restoreWorkspaceSnapshot(stableWorkspaceBeforeUnload);
      if (!shimCatalogActive) parserStatus.textContent = 'TUNE-INI · no catalog loaded';
      appStatus.textContent = `${unloadedSourceName} unloaded`;
    }
    void workspaceRestore.then(() => {
      publishAnalysisInputs();
      resetWorkspaceHistory();
    }, (error: unknown) => {
      // The catalog is already unloaded even if navigation restoration fails.
      publishAnalysisInputs();
      resetWorkspaceHistory();
      setPersistenceStatus(error instanceof Error ? `INI unloaded, but workspace restore failed: ${error.message}` : 'INI unloaded, but workspace restore failed.');
    });
  });

  const msqDocuments = createMsqDocumentLoader({
    canAccept: () => !msqSave?.busy,
    loading(name) {
      msqSave?.setLoading(true);
      setSourceLoadState(loadMsqButton, 'loading', `Reading ${name}; the current tune remains active until validation succeeds.`);
      appStatus.textContent = 'Validating MSQ candidate…';
      parserStatus.textContent = 'TUNE-MSQ · reading local candidate';
    },
    rejected(name, error) {
      msqSave?.setLoading(msqDocuments.pending);
      const detail = (error instanceof Error ? error.message : typeof error === 'string' ? error : '') || 'The MSQ file could not be read.';
      const retained = msqDocuments.current ? `${msqDocuments.current.name} remains active.` : 'No tune has been loaded.';
      setSourceLoadState(loadMsqButton, 'issue', `${name}: ${detail} ${retained} Choose an MSQ file to retry.`);
      appStatus.textContent = `MSQ candidate rejected · ${retained}`;
      parserStatus.textContent = `TUNE-MSQ · ${detail}`;
    },
    accepted(document) {
      activeTuneModel = document.model;
      activeTuneSourceName = document.name;
      msqSave?.setDocument(document);
      const tableCount = document.model.entries.filter(entry => entry.kind === 'table').length;
      const access = document.handle ? 'file handle retained' : 'read-only file load';
      setSourceLoadState(loadMsqButton, 'success', `${document.name} · ${document.model.entries.length.toLocaleString()} tune entries · ${tableCount.toLocaleString()} table(s) · ${document.encoding} · ${access}`);
      appStatus.textContent = `${document.name} loaded · ${document.model.entries.length.toLocaleString()} tune entries`;
      parserStatus.textContent = `TUNE-MSQ · ${tableCount.toLocaleString()} table(s) · session only · ${access}`;
      try { publishAnalysisInputs('tune'); }
      catch (error) {
        const detail = error instanceof Error ? error.message : 'Analysis view update failed.';
        setSourceLoadState(loadMsqButton, 'issue', `${document.name} was accepted, but the active analysis view could not update: ${detail}`);
        appStatus.textContent = `${document.name} loaded · reopen the analysis view to retry its display`;
      }
      msqSave?.setLoading(false);
    },
  });
  msqInput.addEventListener('change', () => {
    const file = msqInput.files?.item(0);
    msqInput.value = '';
    if (file) void msqDocuments.loadFile(file);
  });

  msqSave=createMsqSaveSession({
    capture:()=>analyzerPage.captureVeMsqWrite(),current:snapshot=>analyzerPage.isVeMsqWriteCurrent(snapshot),
    canPrepare:()=>typeof Worker==='function',pickerUnavailable:()=>msqFilePickerUnavailable(),prepare:prepareMsqInWorker,notify:state=>{analyzerPage.setMsqSaveState(state);msqNotice.hidden=!state.reload;if(state.reload)msqNoticeText.textContent=state.message;},
  });
  msqSave.setCatalog(activeIniWriteCatalog);
  checkMsqExternal=()=>msqSave!.checkExternal();
  const saveRequest=(event:Event):void=>{if(!event.defaultPrevented)void msqSave!.save();};
  const reloadRequest=():void=>{
    const handle=msqDocuments.current?.handle;
    if(!msqSave!.busy&&handle&&activeMode==='analyzer')void msqDocuments.choose(async()=>[handle]);
  };
  const enableAccessRequest=():void=>{
    const picker=msqFilePicker();
    if(msqSave!.busy||msqDocuments.pending||msqDocuments.attaching)return;
    if(!picker){msqSave!.reportAccessIssue(msqFilePickerUnavailable()!);return;}
    msqSave!.setLoading(true);
    void msqDocuments.attachAccess(picker).then(result=>{
      if(result.status==='attached'){
        // Access-only update: do not call setTuneModel or publish source acceptance.
        msqSave!.setDocument(result.document);
        loadMsqButton.title=loadMsqButton.title.replace('read-only file load','file handle retained');
        if(parserStatus.textContent?.includes('read-only file load'))parserStatus.textContent=parserStatus.textContent.replace('read-only file load','file handle retained');
      } else if(result.status==='issue')msqSave!.reportAccessIssue(result.message);
    }).finally(()=>msqSave!.setLoading(msqDocuments.pending));
  };
  analyzerPage.element.addEventListener('ve-msq-enable-access-request',enableAccessRequest);
  analyzerPage.element.addEventListener('ve-msq-save-request',saveRequest);
  analyzerPage.element.addEventListener('ve-msq-reload-request',reloadRequest);
  const unsubscribeMsqReview=analyzerPage.onVeWorkingChange(()=>msqSave!.reviewChanged());
  disposeMsqSave=()=>{
    msqSave!.dispose();msqDocuments.dispose();unsubscribeMsqReview();
    analyzerPage.element.removeEventListener('ve-msq-save-request',saveRequest);
    analyzerPage.element.removeEventListener('ve-msq-enable-access-request',enableAccessRequest);
    analyzerPage.element.removeEventListener('ve-msq-reload-request',reloadRequest);
  };

  iniInput.addEventListener('change', () => {
    const file = iniInput.files?.item(0);
    iniInput.value = '';
    if(msqSave?.busy)return;
    if (!file) return;

    loadIniButton.disabled = true;
    setSourceLoadState(loadIniButton, 'loading', `Loading ${file.name}`);
    appStatus.textContent = 'Loading INI…';
    parserStatus.textContent = 'TUNE-INI · reading local file';
    let publicationPending = false;

    void importIniFile(file)
      .then(async (imported) => {
        if(msqSave?.busy)throw new Error('Finish saving MSQ before replacing the INI.');
        const grouped = new Map<string, {
          code: string;
          severity: 'info' | 'warning' | 'error';
          count: number;
        }>();
        for (const diagnostic of imported.diagnostics) {
          const current = grouped.get(diagnostic.code);
          if (current) {
            current.count += 1;
          } else {
            grouped.set(diagnostic.code, {
              code: diagnostic.code,
              severity: diagnostic.severity,
              count: 1,
            });
          }
        }

        performanceDiagnostics.recordIniLoad({
          fileName: imported.fileName,
          ...imported.performance,
          diagnosticGroups: [...grouped.values()],
        });

        const definitions = catalogDefinitions(imported.catalog);
        publicationPending = true;
        analyzerPage.setActive(false);
        activeIniCatalog = imported.catalog;
        activeIniWriteCatalog=imported.msqWriteCatalog;msqSave?.setCatalog(activeIniWriteCatalog);
        activeIniTableDefinitions = imported.tableDefinitions;
        saveIniTableEditorDefinitions(activeIniTableDefinitions, recorder);
        activeIniSourceName = imported.fileName;
        activeIniBinding = undefined;
        try {
          iniCatalogStorage.save(imported.fileName, imported.catalog);
        } catch (error) {
          setPersistenceStatus(
            error instanceof Error
              ? `INI catalog loaded but could not be saved locally: ${error.message}`
              : 'INI catalog loaded but could not be saved locally.',
          );
        }
        if (!shimCatalogActive) loggerPage.setChannelCatalog(definitions, imported.fileName);
        unloadIniButton.disabled = false;
        iniStatus.textContent =
          `${imported.fileName} · ${imported.catalog.entries.length.toLocaleString()} channels · loaded this session`;

        if (currentRawLog && currentRawLog.summary.source.format !== 'TS-SHIM') {
          const persistedReusable = reusableWorkspacePersistenceSuspended
            ? applicationWorkspaceStorage.load()?.workspace
            : undefined;
          const workspaceBeforeBinding = persistedReusable ?? captureWorkspaceState();
          const prepared = bindLogToActiveIni(
            currentRawLog.summary,
            currentRawLog.channelData,
          );
          loggerPage.setLog(
            prepared.summary,
            currentRawLog.recordCount,
            prepared.channelData,
            prepared.binding
              ? {
                  unavailableChannelIds: [...prepared.binding.unavailableChannelIds],
                  channelIdAliases: prepared.binding.workspaceChannelAliases,
                }
              : undefined,
          );
          await restoreWorkspaceSnapshot(workspaceBeforeBinding);
          reusableWorkspacePersistenceSuspended = false;
          resetWorkspaceHistory();
          scheduleWorkspaceSave();
        } else if (reusableWorkspacePersistenceSuspended) {
          const persistedReusable = applicationWorkspaceStorage.load();
          if (persistedReusable) {
            await restoreWorkspaceSnapshot(persistedReusable.workspace);
            reusableWorkspacePersistenceSuspended = false;
            resetWorkspaceHistory();
            scheduleWorkspaceSave();
          } else {
            reusableWorkspacePersistenceSuspended = false;
            scheduleWorkspaceSave();
          }
        }

        publicationPending = false;
        publishAnalysisInputs();

        const warnings = imported.diagnostics.filter(
          (diagnostic) => diagnostic.severity === 'warning',
        ).length;
        const errors = imported.diagnostics.filter(
          (diagnostic) => diagnostic.severity === 'error',
        ).length;

        const iniHasIssues = errors > 0 || warnings > 0;
        setSourceLoadState(
          loadIniButton,
          iniHasIssues ? 'issue' : 'success',
          `${imported.fileName} · ${imported.catalog.entries.length.toLocaleString()} catalog channels · loaded this session`
            + (iniHasIssues ? ` · ${errors + warnings} diagnostic issue${errors + warnings === 1 ? '' : 's'}` : ''),
        );

        appStatus.textContent = errors > 0
          ? `INI loaded · ${errors.toLocaleString()} error diagnostic${errors === 1 ? '' : 's'}`
          : warnings > 0
            ? `INI loaded · ${warnings.toLocaleString()} warning${warnings === 1 ? '' : 's'}`
            : 'INI loaded';

        if (!shimCatalogActive) {
          parserStatus.textContent =
            `INI · ${imported.catalog.entries.length.toLocaleString()} catalog channels · `
            + `${imported.parsed.outputChannels.length.toLocaleString()} outputs · local only`;
        }
        scheduleWorkspaceSave();
      })
      .catch((error: unknown) => {
        if (publicationPending) publishAnalysisInputs();
        setSourceLoadState(
          loadIniButton,
          'issue',
          error instanceof Error ? `INI load failed: ${error.message}` : 'INI load failed',
        );
        appStatus.textContent = 'INI load failed';
        parserStatus.textContent = error instanceof Error
          ? `TUNE-INI · ${error.message}`
          : 'TUNE-INI · parser error';
      })
      .finally(() => {
        loadIniButton.disabled = false;
      });
  });

  const restoreReusableApplicationState = async (): Promise<void> => {
    try {
      const persistedCatalog = iniCatalogStorage.load();
      if (persistedCatalog) {
        activeIniCatalog = persistedCatalog.catalog;
        activeIniTableDefinitions = loadIniTableEditorDefinitions();
        activeIniSourceName = persistedCatalog.sourceName;
        reusableWorkspacePersistenceSuspended = false;
        activeIniBinding = undefined;
        if (!shimCatalogActive) {
          loggerPage.setChannelCatalog(
            catalogDefinitions(persistedCatalog.catalog),
            persistedCatalog.sourceName,
          );
        }
        setSourceLoadState(
          loadIniButton,
          'restored',
          `${persistedCatalog.sourceName} · restored local channel catalog · `
            + `${persistedCatalog.catalog.entries.length.toLocaleString()} channels`,
        );
        unloadIniButton.disabled = false;
        iniStatus.textContent =
          `${persistedCatalog.sourceName} · ${persistedCatalog.catalog.entries.length.toLocaleString()} channels · restored locally`;
        if (!shimCatalogActive) {
          parserStatus.textContent =
            `INI · ${persistedCatalog.catalog.entries.length.toLocaleString()} catalog channels · restored locally`;
        }
      } else {
        activeIniSourceName = undefined;
        unloadIniButton.disabled = true;
        iniStatus.textContent = 'No INI catalog loaded.';
      }
    } catch (error) {
      unloadIniButton.disabled = true;
      iniStatus.textContent = 'Saved INI catalog could not be restored.';
      setSourceLoadState(
        loadIniButton,
        'issue',
        error instanceof Error
          ? `Saved INI catalog not restored: ${error.message}`
          : 'Saved INI catalog not restored',
      );
    }

    try {
      const persisted = applicationWorkspaceStorage.load();
      if (persisted) {
        await restoreWorkspaceSnapshot(persisted.workspace);
        setPersistenceStatus('Reusable workspace structure restored locally.');
      } else {
        setPersistenceStatus('Workspace structure will be saved locally after the first change.');
      }
    } catch (error) {
      applicationWorkspacePersistenceBlocked = true;
      setPersistenceStatus(
        error instanceof Error
          ? `Reusable workspace not restored: ${error.message}`
          : 'Reusable workspace could not be restored.',
      );
    }

    publishAnalysisInputs();
    resetWorkspaceHistory();
  };

  loggerPage.setPlaybackSpeed(Number(playbackSpeed.value));
  loggerPage.setHighZoomSamplePointsVisible(samplePoints.checked);
  loggerPage.setTimelineOverviewTracesVisible(overviewTraces.checked);
  performanceDiagnostics.element.hidden = !performanceVisible.checked;
  void restoreReusableApplicationState();

  let activeStagedImport: StagedMlgImportHandle | undefined;

  const detachRecordedSource = (): void => {
    const source = currentRawLog?.summary.source;
    if (!source || source.format === 'TS-SHIM') return;

    if (workspaceSaveTimer !== undefined) {
      window.clearTimeout(workspaceSaveTimer);
      workspaceSaveTimer = undefined;
    }
    if (activeSourceLoad) finishSourceLoad(activeSourceLoad, 'cancelled');
    activeStagedImport?.cancel();
    activeStagedImport = undefined;

    try {
      applicationWorkspaceStorage.save(captureWorkspaceState());
      applicationWorkspacePersistenceBlocked = false;
    } catch (error) {
      setPersistenceStatus(
        error instanceof Error
          ? `Recorded log unloaded, but reusable workspace could not be saved: ${error.message}`
          : 'Recorded log unloaded, but reusable workspace could not be saved.',
      );
    }

    currentRawLog = undefined;
    activeIniBinding = undefined;
    activeWorkspaceSource = undefined;
    workspacePersistenceBlocked = false;
    reusableWorkspacePersistenceSuspended = false;
    forgetWorkspaceButton.disabled = true;

    loggerPage.setImportError('Recorded log unloaded.');
    loggerPage.setDiagnostics([]);
    if (!shimCatalogActive && activeIniCatalog) {
      loggerPage.setChannelCatalog(
        catalogDefinitions(activeIniCatalog),
        activeIniSourceName ?? 'INI',
      );
    } else if (!shimCatalogActive) {
      loggerPage.clearChannelCatalog();
    }

    loadedLog.textContent = 'No log loaded';
    setSourceLoadState(openButton, 'idle', 'No recorded log loaded.');
    modeChip.dataset.loggerSource = shimCatalogActive ? 'shim-live' : 'recorded';
    if (activeMode === 'logger') {
      modeChip.textContent = shimCatalogActive ? 'LIVE · SHIM' : 'RECORDED';
    }
    appStatus.textContent = `${source.displayName} unloaded`;
    parserStatus.textContent = shimCatalogActive
      ? 'TS-SHIM · live schema source'
      : activeIniCatalog
        ? `INI · ${activeIniCatalog.entries.length.toLocaleString()} catalog channels · no recorded log`
        : 'LOG-MLG · no recorded log loaded';
    publishAnalysisInputs();
    setPersistenceStatus('Recorded log released · INI, MSQ, reusable workspace and runtime diagnostics retained.');
    resetWorkspaceHistory();
  };

  root.addEventListener('epicscope:request-recorded-source-unload', detachRecordedSource);

  root.addEventListener(SHIM_CHANNEL_CATALOG_EVENT, (event) => {
    const detail = (event as CustomEvent<ShimChannelCatalogEventDetail>).detail;
    if (!detail) return;

    if (detail.mode === 'available') {
      shimCatalogActive = true;
      loggerPage.setChannelCatalog(detail.channels, detail.sourceName);
      publishAnalysisInputs();
      if (!currentRawLog) {
        modeChip.dataset.loggerSource = 'shim-live';
        if (activeMode === 'logger') modeChip.textContent = 'LIVE · SHIM';
        appStatus.textContent = `Shim schema active · ${detail.channels.length.toLocaleString()} channels`;
        parserStatus.textContent = `TS-SHIM · ${detail.channels.length.toLocaleString()} schema channels · live source`;
      }
      return;
    }

    shimCatalogActive = false;
    if (activeIniCatalog) {
      loggerPage.setChannelCatalog(
        catalogDefinitions(activeIniCatalog),
        activeIniSourceName ?? 'INI',
      );
    } else {
      loggerPage.clearChannelCatalog();
    }
    publishAnalysisInputs();
    if (!currentRawLog) {
      modeChip.dataset.loggerSource = 'recorded';
      if (activeMode === 'logger') modeChip.textContent = 'RECORDED';
    }
  });

  root.addEventListener(SHIM_CAPTURE_SOURCE_EVENT, (event) => {
    const detail = (event as CustomEvent<ShimCaptureSourceEventDetail>).detail;
    const source = detail?.source;
    if (!source || source.recordCount < 1) return;

    if (detail.mode === 'refresh' && currentRawLog?.summary.source.id === source.summary.source.id) {
      currentRawLog = { summary: source.summary, recordCount: source.recordCount, channelData: source.channelData };
      loadedLog.textContent = source.summary.source.displayName;
      parserStatus.textContent = `TS-SHIM · ${source.recordCount.toLocaleString()} live samples · ${source.summary.channels.length.toLocaleString()} channels`;
      void loggerPage.refreshGrowingLog(source.summary, source.recordCount, { followLatest: detail.followLatest, followWindowMs: 10_000 });
      return;
    }

    if (activeSourceLoad) finishSourceLoad(activeSourceLoad, 'cancelled');
    activeStagedImport?.cancel();
    activeStagedImport = undefined;
    currentRawLog = {
      summary: source.summary,
      recordCount: source.recordCount,
      channelData: source.channelData,
    };
    activeIniBinding = undefined;
    activeWorkspaceSource = undefined;
    workspacePersistenceBlocked = false;
    forgetWorkspaceButton.disabled = true;
    modeChip.dataset.loggerSource = 'shim';

    loggerPage.setLog(
      source.summary,
      source.recordCount,
      source.channelData,
      source.unavailableChannelIds.length > 0
        ? { unavailableChannelIds: source.unavailableChannelIds }
        : undefined,
    );
    loadedLog.textContent = source.summary.source.displayName;
    loggerPage.setDiagnostics(source.summary.diagnostics, source.summary.source);
    parserStatus.textContent = `TS-SHIM · ${source.recordCount.toLocaleString()} samples · ${source.summary.channels.length.toLocaleString()} channels · retained capture`;
    appStatus.textContent = `Shim capture active · ${source.recordCount.toLocaleString()} samples`;
    setPersistenceStatus('Shim capture uses the reusable workspace structure · capture navigation is session-only.');

    if (activeMode !== 'logger') setEpicScopeMode('logger');
    else modeChip.textContent = 'CAPTURE · SHIM';
    void loggerPage.restoreActiveWorkspace().then(() => {
      resetWorkspaceHistory();
      scheduleWorkspaceSave();
    });
  });

  const priorityCaptureSelectorsForWorkspace = (workspaceState: WebWorkspaceState) => {
    const activeWorkspace = workspaceState.logger.workspaces.find((workspace) => workspace.id === workspaceState.logger.activeWorkspaceId);
    if (!activeWorkspace) return [];
    const ids = new Set<string>();
    if (activeWorkspace.panes && activeWorkspace.panes.length > 0) {
      for (const pane of activeWorkspace.panes) for (const id of pane.channelIds) ids.add(id);
    } else {
      for (const id of activeWorkspace.channelIds) ids.add(id);
    }
    const selectors: Array<{ logicalChannelId: string; logicalKey?: string; displayName?: string; unit?: string; sourceChannelId?: string }> = [];
    for (const logicalChannelId of ids) {
      if (logicalChannelId.startsWith('mlg:')) { selectors.push({ logicalChannelId, sourceChannelId: logicalChannelId }); continue; }
      if (!logicalChannelId.startsWith('ini:') || !activeIniCatalog) continue;
      const logicalKey = logicalChannelId.slice(4);
      const entry = activeIniCatalog.byLogicalKey.get(logicalKey);
      if (!entry) continue;
      selectors.push({ logicalChannelId, logicalKey: entry.logicalKey, displayName: entry.displayName, ...(entry.unit ? { unit: entry.unit } : {}) });
    }
    return selectors;
  };

  const prioritizedWorkspaceSourceChannelIds = (
    workspaceState: WebWorkspaceState,
    logicalToSourceChannelId: ReadonlyMap<string, string> | undefined,
  ): string[] => {
    const activeWorkspace = workspaceState.logger.workspaces.find(
      (workspace) => workspace.id === workspaceState.logger.activeWorkspaceId,
    );
    if (!activeWorkspace) return [];

    const logicalIds = new Set<string>();
    if (activeWorkspace.panes && activeWorkspace.panes.length > 0) {
      for (const pane of activeWorkspace.panes) {
        for (const channelId of pane.channelIds) logicalIds.add(channelId);
      }
    } else {
      for (const channelId of activeWorkspace.channelIds) logicalIds.add(channelId);
    }

    const sourceIds = new Set<string>();
    for (const channelId of logicalIds) {
      const sourceId = logicalToSourceChannelId?.get(channelId)
        ?? (channelId.startsWith('mlg:') ? channelId : undefined);
      if (sourceId) sourceIds.add(sourceId);
    }
    return [...sourceIds];
  };

  // Both completed import paths have canonical CRC diagnostics. Keep their
  // presentation identical; only the staged path has a separate validating state.
  const setValidatedMlgLoadStatus = (
    sourceName: string,
    version: number,
    recordCount: number,
    diagnostics: ImportedLogSummary['diagnostics'],
  ): void => {
    const unrecoveredCrcCount = diagnostics.filter(d => d.code === 'mlg-crc-mismatch').length;
    const crcStatus = unrecoveredCrcCount > 0
      ? `CRC checked · ${unrecoveredCrcCount.toLocaleString()} unrecovered CRC record${unrecoveredCrcCount === 1 ? '' : 's'}`
      : 'CRC validated';
    const tailStatus = mlgTailStatus(diagnostics);
    setSourceLoadState(
      openButton,
      hasWarningOrError(diagnostics) ? 'issue' : 'success',
      `${sourceName} · ${crcStatus} · ${recordCount.toLocaleString()} records${tailStatus}`,
    );
    appStatus.textContent = (unrecoveredCrcCount > 0
      ? `Ready · ${unrecoveredCrcCount.toLocaleString()} unrecovered CRC record${unrecoveredCrcCount === 1 ? '' : 's'}`
      : 'Ready') + tailStatus;
    parserStatus.textContent = `MLG v${version} · ${recordCount.toLocaleString()} records · ${crcStatus} · local only${tailStatus}`;
  };

  const recordFullLoad = (
    file: File,
    parsed: Awaited<ReturnType<typeof importMlgFile>>,
  ): void => {
    const now = (): number => globalThis.performance?.now() ?? Date.now();
    currentRawLog = {
      summary: parsed.summary,
      recordCount: parsed.recordIndex.offsets.length,
      channelData: parsed.channelData,
    };
    const prepared = bindLogToActiveIni(parsed.summary, parsed.channelData);
    const uiStart = now();
    const uiPerformance = loggerPage.setLog(
      prepared.summary,
      parsed.recordIndex.offsets.length,
      prepared.channelData,
      prepared.binding
        ? {
            unavailableChannelIds: [...prepared.binding.unavailableChannelIds],
            channelIdAliases: prepared.binding.workspaceChannelAliases,
          }
        : undefined,
    );
    const uiPopulateMs = now() - uiStart;

    performanceDiagnostics.recordLoad({
      fileName: parsed.summary.source.displayName,
      importMode: 'main-thread-full',
      scanMode: parsed.performance.scanMode,
      fileSizeBytes: parsed.summary.source.sizeBytes ?? file.size,
      recordCount: parsed.recordIndex.offsets.length,
      channelCount: parsed.summary.channels.length,
      importTotalMs: parsed.importTotalMs,
      headerMs: parsed.performance.headerMs,
      headerReadMs: parsed.performance.headerReadMs,
      headerCpuMs: parsed.performance.headerCpuMs,
      recordScanMs: parsed.performance.recordScanMs,
      recordReadMs: parsed.performance.recordReadMs,
      recordCpuMs: parsed.performance.recordCpuMs,
      checksumBytes: parsed.performance.checksumBytes,
      checksumCpuMs: parsed.performance.checksumCpuMs,
      checksumBenchmarkMs: parsed.performance.checksumBenchmarkMs,
      diagnosticCpuMs: parsed.performance.diagnosticCpuMs,
      indexCpuMs: parsed.performance.indexCpuMs,
      finalizeMs: parsed.performance.finalizeMs,
      uiPopulateMs,
      uiWorkspaceMs: uiPerformance.workspaceMs,
      uiChannelModelMs: uiPerformance.channelModelMs,
      uiInspectorMs: uiPerformance.inspectorMs,
      uiTimelineMs: uiPerformance.timelineMs,
      uiGraphSetupMs: uiPerformance.graphSetupMs,
      uiLayoutMs: uiPerformance.layoutMs,
      uiValueSearchMs: uiPerformance.valueSearchMs,
      uiViewportMs: uiPerformance.viewportMs,
      uiDiagnosticsMs: uiPerformance.diagnosticsMs,
      sourceReadCount: parsed.sourceStats.readCount,
      sourceBytesRead: parsed.sourceStats.bytesRead,
      physicalReadCount: parsed.sourceStats.physicalReadCount,
      physicalBytesRead: parsed.sourceStats.physicalBytesRead,
      cacheHitBytes: parsed.sourceStats.cacheHitBytes,
      cacheBytes: parsed.sourceStats.cacheBytes,
      cachePageCount: parsed.sourceStats.cachePageCount,
    });

    void loadPersistedWorkspace(parsed.summary.source).then(async (restored) => {
      if (!restored) await loggerPage.restoreActiveWorkspace();
      if (currentRawLog?.channelData !== parsed.channelData) return;
      publishAnalysisInputs();
      resetWorkspaceHistory();
      scheduleWorkspaceSave();
    }).catch((error: unknown) => {
      if (currentRawLog?.channelData !== parsed.channelData) return;
      publishAnalysisInputs();
      setPersistenceStatus(error instanceof Error ? `Log loaded, but workspace restore failed: ${error.message}` : 'Log loaded, but workspace restore failed.');
    });

    loadedLog.textContent = parsed.summary.source.displayName;
    setValidatedMlgLoadStatus(
      parsed.summary.source.displayName,
      parsed.header.version,
      parsed.recordIndex.offsets.length,
      parsed.summary.diagnostics,
    );
  };

  const importOnMainThread = async (file: File, operation?: Operation): Promise<void> => {
    const parsed = await importMlgFile(file);
    if (operation) sourceLoadOperations.set(parsed.summary.source, operation.id);
    recordFullLoad(file, parsed);
    finishSourceLoad(operation, 'success');
  };

  fileInput.addEventListener('change', (event) => {
    const file = fileInput.files?.item(0);
    fileInput.value = '';
    if (!file) return;
    if (activeSourceLoad) finishSourceLoad(activeSourceLoad, 'superseded');
    const loadOperation = observability.beginOperation({ subsystem: 'source', component: 'log-import', name: 'source.load', origin: event.isTrusted ? 'user' : 'programmatic', metadata: { fileName: file.name, fileSizeBytes: file.size } });
    activeSourceLoad = loadOperation;

    modeChip.dataset.loggerSource = 'recorded';
    activeStagedImport?.cancel();
    activeStagedImport = undefined;
    openButton.disabled = true;
    setSourceLoadState(openButton, 'loading', `Loading ${file.name}`);
    loadedLog.textContent = file.name;
    appStatus.textContent = 'Indexing log…';
    parserStatus.textContent = 'LOG-MLG · reading local file';

    if (!supportsStagedMlgWorker()) {
      void importOnMainThread(file, loadOperation)
        .catch((error: unknown) => {
          const message = importErrorMessage(error);
          currentRawLog = undefined;
          finishSourceLoad(loadOperation, 'failure');
          loggerPage.setImportError(message, loadOperation ? { operationId: loadOperation.id } : {});
          publishAnalysisInputs();
          activeWorkspaceSource = undefined;
          workspacePersistenceBlocked = false;
          forgetWorkspaceButton.disabled = true;
          setPersistenceStatus('Open a log to enable per-log local restore.');
          setSourceLoadState(openButton, 'issue', `Log import failed: ${message}`);
          appStatus.textContent = 'Import failed';
          parserStatus.textContent = 'LOG-MLG · parser error';
        })
        .finally(() => { openButton.disabled = false; });
      return;
    }

    const priorityCapture = priorityCaptureSelectorsForWorkspace(captureWorkspaceState());
    const staged = importMlgFileStaged(file, priorityCapture);
    activeStagedImport = staged;

    void staged.indexed
      .then((indexed) => {
        if (activeStagedImport !== staged) return;

        if (loadOperation) sourceLoadOperations.set(indexed.summary.source, loadOperation.id);
        const now = (): number => globalThis.performance?.now() ?? Date.now();
        const pendingDiagnostic = {
          code: 'mlg-crc-validation-pending',
          severity: 'info' as const,
          message: 'Record CRC validation is queued until the initial workspace channel restore completes.',
          recoverable: true,
        };
        const reusableWorkspaceBeforeLog = captureWorkspaceState();
        const rawSummary: ImportedLogSummary = {
          ...indexed.summary,
          diagnostics: [...indexed.summary.diagnostics, pendingDiagnostic],
        };
        currentRawLog = {
          summary: rawSummary,
          recordCount: indexed.recordIndex.offsets.length,
          channelData: indexed.channelData,
        };
        const prepared = bindLogToActiveIni(rawSummary, indexed.channelData);
        const uiStart = now();
        const uiPerformance = loggerPage.setLog(
          prepared.summary,
          indexed.recordIndex.offsets.length,
          prepared.channelData,
          prepared.binding
            ? {
                unavailableChannelIds: [...prepared.binding.unavailableChannelIds],
                channelIdAliases: prepared.binding.workspaceChannelAliases,
              }
            : undefined,
        );
        const uiPopulateMs = now() - uiStart;

        performanceDiagnostics.recordLoad({
          fileName: indexed.summary.source.displayName,
          importMode: 'worker-staged',
          scanMode: indexed.performance.scanMode,
          fileSizeBytes: indexed.summary.source.sizeBytes ?? file.size,
          recordCount: indexed.recordIndex.offsets.length,
          channelCount: indexed.summary.channels.length,
          importTotalMs: indexed.importTotalMs,
          headerMs: indexed.performance.headerMs,
          headerReadMs: indexed.performance.headerReadMs,
          headerCpuMs: indexed.performance.headerCpuMs,
          recordScanMs: indexed.performance.recordScanMs,
          recordReadMs: indexed.performance.recordReadMs,
          recordCpuMs: indexed.performance.recordCpuMs,
          checksumBytes: 0,
          checksumCpuMs: 0,
          checksumBenchmarkMs: 0,
          diagnosticCpuMs: indexed.performance.diagnosticCpuMs,
          indexCpuMs: indexed.performance.indexCpuMs,
          finalizeMs: indexed.performance.finalizeMs,
          uiPopulateMs,
          uiWorkspaceMs: uiPerformance.workspaceMs,
          uiChannelModelMs: uiPerformance.channelModelMs,
          uiInspectorMs: uiPerformance.inspectorMs,
          uiTimelineMs: uiPerformance.timelineMs,
          uiGraphSetupMs: uiPerformance.graphSetupMs,
          uiLayoutMs: uiPerformance.layoutMs,
          uiValueSearchMs: uiPerformance.valueSearchMs,
          uiViewportMs: uiPerformance.viewportMs,
          uiDiagnosticsMs: uiPerformance.diagnosticsMs,
          sourceReadCount: indexed.sourceStats.readCount,
          sourceBytesRead: indexed.sourceStats.bytesRead,
          physicalReadCount: indexed.sourceStats.physicalReadCount,
          physicalBytesRead: indexed.sourceStats.physicalBytesRead,
          cacheHitBytes: indexed.sourceStats.cacheHitBytes,
          cacheBytes: indexed.sourceStats.cacheBytes,
          cachePageCount: indexed.sourceStats.cachePageCount,
          workerSourceRuntime: indexed.sourceRuntime,
        });

        const reusablePriorities = prioritizedWorkspaceSourceChannelIds(
          reusableWorkspaceBeforeLog,
          prepared.binding?.logicalToSourceChannelId,
        );
        let persistedPriorities: string[] = [];
        try {
          const persistedForPriority = workspaceStorage.load(indexed.summary.source, { channelPrioritiesOnly: true });
          if (persistedForPriority) {
            persistedPriorities = prioritizedWorkspaceSourceChannelIds(
              persistedForPriority.workspace,
              prepared.binding?.logicalToSourceChannelId,
            );
          }
        } catch {
        }
        const prioritizedSourceChannelIds = [...new Set([
          ...reusablePriorities,
          ...persistedPriorities,
        ])];
        staged.startValidation(prioritizedSourceChannelIds);

        let validationApplied = false;
        let publishedValidatedContext = false;
        const workspaceRestore = loadPersistedWorkspace(indexed.summary.source).then(async (restored) => {
          if (!restored) await loggerPage.restoreActiveWorkspace();
          if (currentRawLog?.channelData !== indexed.channelData) return;
          publishAnalysisInputs();
          publishedValidatedContext = validationApplied;
          resetWorkspaceHistory();
          scheduleWorkspaceSave();
        });
        void workspaceRestore.catch((error: unknown) => {
          if (currentRawLog?.channelData !== indexed.channelData) return;
          publishAnalysisInputs();
          publishedValidatedContext = validationApplied;
          setPersistenceStatus(error instanceof Error ? `Log loaded, but workspace restore failed: ${error.message}` : 'Log loaded, but workspace restore failed.');
        });

        loadedLog.textContent = indexed.summary.source.displayName;
        setSourceLoadState(
          openButton,
          'loading',
          prioritizedSourceChannelIds.length > 0
            ? `${indexed.summary.source.displayName} · prioritizing ${prioritizedSourceChannelIds.length.toLocaleString()} restored channel(s) during CRC validation`
            : `${indexed.summary.source.displayName} · CRC validating`,
        );
        appStatus.textContent = prioritizedSourceChannelIds.length > 0
          ? 'Ready · prioritizing restored channels during CRC…'
          : 'Ready · validating CRC…';
        parserStatus.textContent = `MLG v${indexed.header.version} · ${indexed.recordIndex.offsets.length.toLocaleString()} records · CRC validating`;
        appStatus.textContent += mlgTailStatus(indexed.summary.diagnostics);
        parserStatus.textContent += mlgTailStatus(indexed.summary.diagnostics);
        openButton.title += mlgTailStatus(indexed.summary.diagnostics);
        openButton.disabled = false;

        void staged.validated
          .then(async (validated) => {
            if (activeStagedImport !== staged) return;
            if (currentRawLog?.channelData === indexed.channelData) {
              currentRawLog = {
                ...currentRawLog,
                summary: {
                  ...indexed.summary,
                  diagnostics: validated.diagnostics,
                },
              };
            }
            loggerPage.setDiagnostics(validated.diagnostics, indexed.summary.source);
            loggerPage.refreshValidity();
            validationApplied = true;
            // Wait for restore before publishing the final source/validity revision.

            await workspaceRestore.catch(() => undefined);
            if (activeStagedImport !== staged) return;
            if (!publishedValidatedContext) publishAnalysisInputs();
            const postValidationRuntime = loggerPage.getRuntimeDiagnosticSnapshot();
            if (
              postValidationRuntime.activeTraceCount
              < postValidationRuntime.renderableAssignedChannelCount
            ) {
              loggerPage.reconcileAssignedChannels();
            }

            performanceDiagnostics.recordValidation({
              fileName: indexed.summary.source.displayName,
              fullyValidatedMs: validated.completedMs,
              validationMs: validated.performance.totalMs,
              validationReadMs: validated.performance.sourceReadMs,
              validationChecksumCpuMs: validated.performance.checksumCpuMs,
              validationDiagnosticCpuMs: validated.performance.diagnosticCpuMs,
              validationChecksumBytes: validated.performance.checksumBytes,
              validationMode: validated.validationMode,
              ...(validated.sidecar ? {
                sidecarStatus: validated.sidecar.performance.totalMs === 0 ? 'reused' as const : 'built' as const,
                sidecarTotalMs: validated.sidecar.performance.totalMs,
                sidecarTransposeMs: validated.sidecar.performance.transposeMs,
                sidecarWriteMs: validated.sidecar.performance.writeMs,
                sidecarBytesWritten: validated.sidecar.performance.bytesWritten,
                sidecarStripeCount: validated.sidecar.manifest.stripes.length,
                sidecarTargetStripeBytes: validated.sidecar.manifest.targetStripeBytes,
                sidecarTotalBytes: validated.sidecar.manifest.totalBytes,
              } : {}),
            });
            setValidatedMlgLoadStatus(
              indexed.summary.source.displayName,
              indexed.header.version,
              indexed.recordIndex.offsets.length,
              validated.diagnostics,
            );
            finishSourceLoad(loadOperation, 'success');
            activeStagedImport = undefined;
          })
          .catch((error: unknown) => {
            if (activeStagedImport !== staged) return;
            loggerPage.setDiagnostics([
              ...indexed.summary.diagnostics,
              {
                code: 'mlg-crc-validation-failed',
                severity: 'error',
                message: error instanceof Error ? error.message : 'CRC validation worker failed.',
                recoverable: true,
              },
            ], indexed.summary.source);
            finishSourceLoad(loadOperation, 'failure');
            setSourceLoadState(openButton, 'issue', 'Log loaded, but CRC validation failed');
            appStatus.textContent = 'Ready · CRC validation failed';
            parserStatus.textContent = 'LOG-MLG · background CRC validation failed';
            activeStagedImport = undefined;
          });
      })
      .catch((workerError: unknown) => {
        if (activeStagedImport !== staged) return;
        activeStagedImport = undefined;
        if (workerError instanceof MlgFormatError) {
          currentRawLog = undefined;
          finishSourceLoad(loadOperation, 'failure');
          loggerPage.setImportError(importErrorMessage(workerError), loadOperation ? {operationId:loadOperation.id} : {});
          publishAnalysisInputs();
          activeWorkspaceSource = undefined;workspacePersistenceBlocked = false;forgetWorkspaceButton.disabled = true;
          setPersistenceStatus('Open a log to enable per-log local restore.');
          setSourceLoadState(openButton, 'issue', `Log import failed: ${importErrorMessage(workerError)}`);
          appStatus.textContent = 'Import failed';parserStatus.textContent = 'LOG-MLG · parser error';openButton.disabled = false;
          return;
        }
        setSourceLoadState(openButton, 'loading', `${file.name} · worker unavailable, using main thread`);
        recorder.record({ recordKind: 'event', subsystem: 'source', component: 'log-import', name: 'source.load.worker-fallback', origin: 'system', ...(loadOperation ? { operationId: loadOperation.id } : {}) });
        appStatus.textContent = 'Worker unavailable · using main thread…';
        parserStatus.textContent = 'LOG-MLG · worker fallback';
        void importOnMainThread(file, loadOperation)
          .catch((error: unknown) => {
            const message = importErrorMessage(error ?? workerError);
            currentRawLog = undefined;
            finishSourceLoad(loadOperation, 'failure');
            loggerPage.setImportError(message, loadOperation ? { operationId: loadOperation.id } : {});
            publishAnalysisInputs();
            setSourceLoadState(openButton, 'issue', `Log import failed: ${message}`);
            appStatus.textContent = 'Import failed';
            parserStatus.textContent = 'LOG-MLG · parser error';
          })
          .finally(() => { openButton.disabled = false; });
      });
  });

  app.append(header, msqNotice, loggerPage.element, analyzerPage.element, histogramPage.element, footer, fileInput, iniInput, msqInput);
  root.append(app);
  observeAcceptedInputs();
  for (const view of ['logger', 'analyzer', 'histogram']) recorder.record({ recordKind: 'event', subsystem: 'navigation', component: 'shell', name: 'page.visibility.changed', origin: 'system', activeView: view, visibility: view === activeMode ? 'active' : 'hidden' });
  observability.checkpoint('application.shell-mounted');
}
