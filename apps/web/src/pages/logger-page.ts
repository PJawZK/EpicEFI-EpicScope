import { isFileRecordingFormat } from '../../../../core/log-model/log-types';
import {projectChannelUnavailable} from '../../../../core/parsers/mlg/mlg-continuity';
import { sourceIntegrityMarkersFromDiagnostics, type DiagnosticMarkerPlacement, type SourceIntegrityMarker } from '../app/source-integrity-markers';
import { createOwnerEvidence } from '../observability/producers/owner';
import type { ObservabilityRecorder } from '../observability/recorder';
import { recordParserEvidence, type ParserEvidenceContext } from '../observability/producers/parser';
import type {
  ChannelDefinition,
  ImportedLogSummary,
  NumericChannelDataSource,
  NumericChannelRange,
  LogMarker,
  LogTimeRange,
  ParserDiagnostic,
  LogSourceIdentity,
} from '../../../../core/log-model/log-types';
import { extendLiveViewport } from '../../../../core/timeline/live-follow';
import {
  cursorAfterViewportPan,
  centerViewportOn,
  createFullViewport,
  fitViewport,
  followCursor,
  panViewport,
  resizeViewport,
  viewportEquals,
  zoomViewport,
  type TimelineViewport,
} from '../../../../core/timeline/viewport-state';
import {
  createGraphViewport,
  type GraphChannelPerformance,
} from '../components/graph-viewport';
import { createTimelineShell, type TimelineViewportIntent } from '../components/timeline-shell';
import { createParserDiagnosticsIndicator } from '../components/parser-diagnostics-indicator';
import { createInspectorPanel } from '../panels/inspector-panel';
import { formatInspectorChannelValue } from '../panels/inspector-channel-view';
import { createChannelValueSearchPanel } from '../panels/channel-value-search-panel';
import { createRangeQualificationPanel } from '../panels/range-qualification-panel';
import { findNumericEvents } from '../../../../core/analysis/events';
import { qualifyNumericSamples } from '../../../../core/analysis/sample-qualification';
import {
  normalizeWorkspaceChannelIds,
  renderableWorkspaceChannelIds,
} from '../state/workspace-channel-identity';
import type {
  GraphPaneGeometry,
  GraphPaneSnapshot,
  GraphWorkspaceLayout,
  GraphWorkspaceSnapshot,
  LoggerWorkspaceState,
} from '../state/workspace-state';
import {
  GRAPH_PANE_IDS,
  DEFAULT_FREEFORM_ARRANGEMENT,
  clampPaneResize,
  createEmptyPaneStates,
  freeformArrangement,
  normalizePaneStates,
  paneCountForLayout,
  type FreeformArrange,
  type GraphPaneState,
} from '../state/logger-pane-layout';
import {
  availableStarterWorkspaceTemplates,
  GENERIC_STARTER_WORKSPACE_TEMPLATES,
  starterWorkspaceTemplate,
  SINGLE_RESOLVER_TEST_WORKSPACE,
  type StarterWorkspaceTemplate,
} from '../state/built-in-workspace-templates';
import { resolveLoggerStarterPaneGroups, materializeStarterWorkspace, legacyBuiltInWorkspaceRuntimeId } from '../state/prepopulated-workspace-runtime';
import { loggerWorkspaceEditingAvailable } from '../state/logger-workspace-capabilities';

const MAX_ACTIVE_WEB_TRACES = 8;
const SINGLE_RESOLVER_RUNTIME_ID = legacyBuiltInWorkspaceRuntimeId(SINGLE_RESOLVER_TEST_WORKSPACE);

export interface LoggerChannelPerformance extends GraphChannelPerformance {
  readonly channelName: string;
}

export interface LoggerUiPopulationPerformance {
  readonly totalMs: number;
  readonly workspaceMs: number;
  readonly channelModelMs: number;
  readonly inspectorMs: number;
  readonly timelineMs: number;
  readonly graphSetupMs: number;
  readonly layoutMs: number;
  readonly valueSearchMs: number;
  readonly viewportMs: number;
  readonly diagnosticsMs: number;
}

export interface LoggerWorkspaceRestorePerformance {
  readonly totalMs: number;
  readonly prepareMs: number;
  readonly prepareStateMs: number;
  readonly prepareClearMs: number;
  readonly prepareLayoutMs: number;
  readonly prepareViewportMs: number;
  readonly preparePaneRequestsMs: number;
  readonly prepareBatchPlanMs: number;
  readonly sharedBatchMs: number;
  readonly activationMs: number;
  readonly activationScheduleMs: number;
  readonly activationAwaitMs: number;
  readonly activationToggleDispatchMaxMs: number;
  readonly activationLoadPendingMaxMs: number;
  readonly activationToggleAwaitMaxMs: number;
  readonly activationApplyResultsMaxMs: number;
  readonly activationGraphTotalMs: number;
  readonly activationChannelLookupMs: number;
  readonly activationStatisticsScaleMs: number;
  readonly activationTraceRegistrationMs: number;
  readonly activationReadoutMs: number;
  readonly activationCursorMs: number;
  readonly activationDrawMs: number;
  readonly activationEnvelopeMs: number;
  readonly activationDrawSetupMs: number;
  readonly activationDrawTraceMs: number;
  readonly activationDrawOverlayMs: number;
  readonly finalSyncMs: number;
  readonly finalSyncResolveMs: number;
  readonly finalSyncAssignedNormalizeMs: number;
  readonly finalSyncInspectorActiveMs: number;
  readonly finalSyncInspectorQueuedMs: number;
  readonly finalSyncValueSearchMs: number;
  readonly finalSyncAssignedSyncMs: number;
  readonly finalSyncOverviewMs: number;
  readonly visiblePaneCount: number;
  readonly assignedChannelCount: number;
  readonly requestedChannelCount: number;
  readonly uniqueRequestedChannelCount: number;
  readonly cacheHit: boolean;
  readonly physicalReadCount: number;
  readonly physicalBytesRead: number;
  readonly physicalReadMs: number;
}

export interface LoggerRuntimeDiagnosticSnapshot {
  readonly hasChannelDataSource: boolean;
  readonly channelDefinitionCount: number;
  readonly catalogChannelCount: number;
  readonly unavailableChannelCount: number;
  readonly aliasCount: number;
  readonly activeWorkspaceId: string;
  readonly workspaceCount: number;
  readonly restoringWorkspaceState: boolean;
  readonly visiblePaneCount: number;
  readonly assignedChannelCount: number;
  readonly renderableAssignedChannelCount: number;
  readonly unavailableAssignedChannelCount: number;
  readonly activeTraceCount: number;
  readonly activeTraceRangeBytes: number;
  readonly panes: readonly {
    readonly id: string;
    readonly visible: boolean;
    readonly assignedChannelIds: readonly string[];
    readonly renderableAssignedChannelIds: readonly string[];
    readonly unavailableAssignedChannelIds: readonly string[];
    readonly activeChannelIds: readonly string[];
  }[];
}

export interface LoggerAnalysisTraceContext {
  readonly channel: ChannelDefinition;
  readonly range: NumericChannelRange;
  readonly complete: boolean;
  readonly color: string;
}

export interface LoggerAnalysisContext {
  /** Canonical source-bound continuity metadata; display text is never analytical authority. */
  readonly sourceIntegrity?: readonly SourceIntegrityMarker[];
  /** Stable source lifetime plus changes to its sample/validity data, independent of navigation. */
  readonly source?: { readonly identity: object; readonly sampleCount: number; readonly revision: number; readonly descriptor?: LogSourceIdentity };
  readonly traces: readonly LoggerAnalysisTraceContext[];
  readonly channels: readonly ChannelDefinition[];
  /** Bound to this context's source, available catalog and sample extent; no implicit rebinding on replacement. */
  readonly loadTraces: (
    channelIds: readonly string[],
    startMs?: number,
    endMs?: number,
  ) => Promise<readonly LoggerAnalysisTraceContext[]>;
  readonly openSamplesInLogger?: (request: {
    readonly sampleIndices: readonly number[];
    readonly timeMs: readonly number[];
    readonly label: string;
  }) => void;
  /** Authoritative whole-source extent captured with this source-bound context. */
  readonly sourceTimeRange?: { readonly startMs: number; readonly endMs: number };
  /** True means accepted (including unchanged). Reject commands from retired source/extents. */
  readonly setAnalysisRange?: (request: { readonly startMs: number; readonly endMs: number }) => boolean;
  readonly openRangeInLogger?: (request: {
    readonly startMs: number;
    readonly endMs: number;
    readonly label: string;
  }) => void;
  readonly aTimeMs: number | undefined;
  readonly bTimeMs: number | undefined;
  readonly savedRanges: readonly import('../state/workspace-state').SavedTimelineRangeState[];
}

export interface LoggerPageController {
  cancelNavigationGesture():void;
  clearHoverInspection():void;
  readonly element: HTMLElement;
  readonly graphSelector: HTMLElement;
  readonly headerTools: HTMLElement;
  readonly keyboardShortcutsControl: HTMLElement;
  readonly diagnosticsControl: HTMLElement;
  setLog(
    summary: ImportedLogSummary,
    recordCount: number,
    channelData: NumericChannelDataSource,
    options?: {
      readonly unavailableChannelIds?: readonly string[];
      readonly channelIdAliases?: ReadonlyMap<string, string>;
    },
  ): LoggerUiPopulationPerformance;
  setChannelCatalog(channels: readonly ChannelDefinition[], sourceName: string): void;
  clearChannelCatalog(): void;
  setImportError(message: string, context?: ParserEvidenceContext): void;
  getParserDiagnosticsReport(): string;
  getParserDiagnosticsEvidence(): readonly ParserDiagnostic[];
  setDiagnostics(diagnostics: readonly ParserDiagnostic[], expectedSource?: LogSourceIdentity): void;
  dismissSourceIntegrityNotice(target: Node): void;
  disposeSourceIntegrity(): void;
  refreshValidity(): void;
  refreshGrowingLog(
    summary: ImportedLogSummary,
    recordCount: number,
    options?: { readonly followLatest?: boolean; readonly followWindowMs?: number },
  ): Promise<void>;
  setPlaybackSpeed(speed: number): void;
  getDiagnosticMarkerPlacement(): DiagnosticMarkerPlacement;
  setDiagnosticMarkerPlacement(placement: DiagnosticMarkerPlacement): void;
  setHighZoomSamplePointsVisible(visible: boolean): void;
  setTimelineOverviewTracesVisible(visible: boolean): void;
  onChannelPerformance(listener: (performance: LoggerChannelPerformance) => void): void;
  onWorkspaceRestorePerformance(
    listener: (performance: LoggerWorkspaceRestorePerformance) => void,
  ): void;
  onWorkspaceMutation(listener: () => void): void;
  onAnalyzeRange(listener: () => void): void;
  getWorkspaceState(): LoggerWorkspaceState;
  getRuntimeDiagnosticSnapshot(): LoggerRuntimeDiagnosticSnapshot;
  getAnalysisContext(): LoggerAnalysisContext;
  getAnalysisSourceState(): { readonly identity: object | undefined; readonly revision: number; readonly sampleCount: number; readonly aTimeMs: number | undefined; readonly bTimeMs: number | undefined };
  focusAnalysisTimes(timeMs: readonly number[]): void;
  focusAnalysisRange(startMs: number, endMs: number): void;
  refreshAnalysisRangeStatistics(): void;
  restoreWorkspaceState(state: LoggerWorkspaceState): Promise<void>;
  restoreActiveWorkspace(): Promise<void>;
  reconcileAssignedChannels(): void;
}

interface GraphWorkspaceSummary {
  readonly id: string;
  name: string;
}

interface GraphWorkspaceState extends GraphWorkspaceSummary {
  layout: GraphWorkspaceLayout;
  activePaneId: string;
  panes: GraphPaneState[];
  paneGeometry: Record<string, GraphPaneGeometry>;
  minimizedPaneIds: string[];
  maximizedPaneId: string | undefined;
  freeformArrange: FreeformArrange;
  viewport: TimelineViewport | undefined;
  cursorTimeMs: number;
  viewHistory: TimelineViewport[];
  viewHistoryIndex: number;
  lastHistoryMutationMs: number;
}

interface GraphSelectorController {
  readonly element: HTMLElement;
  setWorkspaces(workspaces: readonly GraphWorkspaceSummary[], activeId: string): void;
  setTemplates(templates: readonly StarterWorkspaceTemplate[]): void;
  setEnabled(enabled: boolean): void;
  onSelect(listener: (workspaceId: string) => void): void;
  onCreate(listener: (templateId: string | undefined) => void): void;
  onRename(listener: () => void): void;
  onDuplicate(listener: () => void): void;
  onDelete(listener: () => void): void;
}

function createGraphSelector(): GraphSelectorController {
  let workspaces: readonly GraphWorkspaceSummary[] = [{ id: SINGLE_RESOLVER_RUNTIME_ID, name: 'General' }];
  let activeId = SINGLE_RESOLVER_RUNTIME_ID;
  let templates: readonly StarterWorkspaceTemplate[] = availableStarterWorkspaceTemplates([]);
  let enabled = false;
  let selectListener: ((workspaceId: string) => void) | undefined;
  let createListener: ((templateId: string | undefined) => void) | undefined;
  let renameListener: (() => void) | undefined;
  let duplicateListener: (() => void) | undefined;
  let deleteListener: (() => void) | undefined;

  const root = document.createElement('div');
  root.className = 'graph-selector-wrap';
  root.innerHTML = `
    <button type="button" class="graph-selector-button" aria-haspopup="menu" aria-expanded="false">
      <span>General - Graph</span>
      <span class="graph-selector-chevron" aria-hidden="true"></span>
    </button>
    <div class="graph-selector-menu" role="menu" hidden>
      <div class="graph-selector-list"></div>
      <div class="graph-selector-actions">
        <button type="button" data-workspace-action="new">＋ New graph</button>
        <div class="graph-selector-new-options" hidden>
          <button type="button" data-workspace-create="blank">Blank graph</button>
          <div class="graph-selector-template-flyout">
            <button type="button" class="graph-selector-template-trigger" aria-haspopup="menu" aria-expanded="false">
              <span>From template</span>
              <span class="graph-selector-template-arrow" aria-hidden="true">›</span>
            </button>
            <div class="graph-selector-template-panel" role="menu" hidden>
              <div class="graph-selector-template-list"></div>
            </div>
          </div>
        </div>
        <button type="button" data-workspace-action="rename">Rename</button>
        <button type="button" data-workspace-action="duplicate">Duplicate</button>
        <button type="button" data-workspace-action="delete">Delete</button>
      </div>
    </div>
  `;

  const button = root.querySelector<HTMLButtonElement>('.graph-selector-button');
  const buttonLabel = button?.querySelector<HTMLElement>('span');
  const menu = root.querySelector<HTMLElement>('.graph-selector-menu');
  const list = root.querySelector<HTMLElement>('.graph-selector-list');
  const newOptions = root.querySelector<HTMLElement>('.graph-selector-new-options');
  const templateFlyout = root.querySelector<HTMLElement>('.graph-selector-template-flyout');
  const templateTrigger = root.querySelector<HTMLButtonElement>('.graph-selector-template-trigger');
  const templatePanel = root.querySelector<HTMLElement>('.graph-selector-template-panel');
  const templateList = root.querySelector<HTMLElement>('.graph-selector-template-list');
  const actionButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-workspace-action]')];
  if (!button || !buttonLabel || !menu || !list || !newOptions || !templateFlyout || !templateTrigger || !templatePanel || !templateList) {
    throw new Error('Graph selector structure is incomplete.');
  }

  const renderTemplates = (): void => {
    const templateFragment = document.createDocumentFragment();
    for (const template of templates) {
      const templateButton = document.createElement('button');
      templateButton.type = 'button';
      templateButton.dataset.workspaceTemplateId = template.id;
      const label = document.createElement('span');
      label.textContent = template.name;
      templateButton.append(label);
      if (template.description) {
        const detail = document.createElement('small');
        detail.className = 'graph-selector-template-detail';
        detail.textContent = template.description;
        templateButton.append(detail);
      }
      templateFragment.append(templateButton);
    }
    templateList.replaceChildren(templateFragment);
  };
  renderTemplates();

  const setTemplatePanelOpen = (open: boolean): void => {
    templatePanel.hidden = !open;
    templateTrigger.setAttribute('aria-expanded', String(open));
  };

  const close = (): void => {
    menu.hidden = true;
    newOptions.hidden = true;
    setTemplatePanelOpen(false);
    button.setAttribute('aria-expanded', 'false');
  };

  const render = (): void => {
    const active = workspaces.find((workspace) => workspace.id === activeId) ?? workspaces[0];
    const displayName = (name: string): string => /\s-\sGraph$/.test(name) ? name : `${name} - Graph`;
    buttonLabel.textContent = displayName(active?.name ?? 'General');
    button.disabled = !enabled;

    const fragment = document.createDocumentFragment();
    for (const workspace of workspaces) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.className = 'graph-selector-choice';
      choice.classList.toggle('graph-selector-choice--active', workspace.id === activeId);
      choice.setAttribute('role', 'menuitem');
      choice.setAttribute('aria-current', workspace.id === activeId ? 'page' : 'false');
      choice.dataset.workspaceId = workspace.id;

      const label = document.createElement('span');
      label.textContent = displayName(workspace.name);
      const detail = document.createElement('small');
      detail.textContent = workspace.id === activeId ? 'Current graph workspace' : 'Switch workspace';
      choice.append(label, detail);
      fragment.append(choice);
    }
    list.replaceChildren(fragment);

    for (const actionButton of actionButtons) actionButton.disabled = !enabled;
  };

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (button.disabled) return;
    const nextOpen = menu.hidden;
    menu.hidden = !nextOpen;
    button.setAttribute('aria-expanded', String(nextOpen));
  });
  menu.addEventListener('click', (event) => {
    event.stopPropagation();
    const target = event.target;
    if (!(target instanceof Element)) return;
    const choice = target.closest<HTMLButtonElement>('[data-workspace-id]');
    if (choice?.dataset.workspaceId) {
      close();
      selectListener?.(choice.dataset.workspaceId);
      return;
    }
    const blankButton = target.closest<HTMLButtonElement>('[data-workspace-create="blank"]');
    if (blankButton) {
      close();
      createListener?.(undefined);
      return;
    }
    const templateTriggerButton = target.closest<HTMLButtonElement>('.graph-selector-template-trigger');
    if (templateTriggerButton) {
      setTemplatePanelOpen(Boolean(templatePanel.hidden));
      return;
    }
    const templateButton = target.closest<HTMLButtonElement>('[data-workspace-template-id]');
    if (templateButton?.dataset.workspaceTemplateId) {
      close();
      createListener?.(templateButton.dataset.workspaceTemplateId);
      return;
    }
    const actionButton = target.closest<HTMLButtonElement>('[data-workspace-action]');
    if (!actionButton || actionButton.disabled) return;
    if (actionButton.dataset.workspaceAction === 'new') {
      newOptions.hidden = !newOptions.hidden;
      setTemplatePanelOpen(false);
      return;
    }
    close();
    switch (actionButton.dataset.workspaceAction) {
      case 'rename': renameListener?.(); break;
      case 'duplicate': duplicateListener?.(); break;
      case 'delete': deleteListener?.(); break;
    }
  });
  templateFlyout.addEventListener('mouseenter', () => {
    if (!newOptions.hidden) setTemplatePanelOpen(true);
  });
  templateFlyout.addEventListener('mouseleave', () => setTemplatePanelOpen(false));
  templateFlyout.addEventListener('focusin', () => {
    if (!newOptions.hidden) setTemplatePanelOpen(true);
  });
  templateFlyout.addEventListener('focusout', (event) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !templateFlyout.contains(next)) setTemplatePanelOpen(false);
  });
  document.addEventListener('click', close);

  render();
  return {
    element: root,
    setWorkspaces: (nextWorkspaces, nextActiveId) => {
      workspaces = nextWorkspaces;
      activeId = nextActiveId;
      render();
    },
    setTemplates: (nextTemplates) => {
      templates = nextTemplates;
      renderTemplates();
    },
    setEnabled: (nextEnabled) => {
      enabled = nextEnabled;
      if (!enabled) close();
      render();
    },
    onSelect: (listener) => { selectListener = listener; },
    onCreate: (listener) => { createListener = listener; },
    onRename: (listener) => { renameListener = listener; },
    onDuplicate: (listener) => { duplicateListener = listener; },
    onDelete: (listener) => { deleteListener = listener; },
  };
}

function createInitialWorkspace(
  id: string,
  name: string,
  layout: GraphWorkspaceLayout = 'single',
): GraphWorkspaceState {
  return {
    id,
    name,
    layout,
    activePaneId: 'pane-1',
    panes: createEmptyPaneStates(),
    paneGeometry: freeformArrangement(DEFAULT_FREEFORM_ARRANGEMENT),
    minimizedPaneIds: [],
    maximizedPaneId: undefined,
    freeformArrange: DEFAULT_FREEFORM_ARRANGEMENT,
    viewport: undefined,
    cursorTimeMs: 0,
    viewHistory: [],
    viewHistoryIndex: -1,
    lastHistoryMutationMs: 0,
  };
}

export function createLoggerPage(parserEvidence?: { readonly recorder: ObservabilityRecorder; readonly sourceContext: (source: LogSourceIdentity) => ParserEvidenceContext }): LoggerPageController {
  const ownerEvidence = createOwnerEvidence(parserEvidence?.recorder, 'logger-context');
  let parserContext: ParserEvidenceContext = {};
  const inspector = createInspectorPanel();
  const timeline = createTimelineShell();
  const diagnostics = createParserDiagnosticsIndicator(model => {
    if (parserEvidence) recordParserEvidence(parserEvidence.recorder, model, parserContext);
  });
  const valueSearch = createChannelValueSearchPanel();
  const rangeQualification = createRangeQualificationPanel();
  const graphSelector = createGraphSelector();
  let viewport: TimelineViewport | undefined;
  let analysisStartMs: number | undefined;
  let analysisRangeStatisticsDirty = false;
  let analysisEndMs: number | undefined;
  let previousCursorTimeMs = 0;
  let workspaceCounter = 1;
  let workspaceGeneration = 0;
  let starterWorkspaceMaterialized = false;
  let activeWorkspaceId = SINGLE_RESOLVER_RUNTIME_ID;
  let workspaces: GraphWorkspaceState[] = [
    createInitialWorkspace(
      SINGLE_RESOLVER_RUNTIME_ID,
      SINGLE_RESOLVER_TEST_WORKSPACE.name,
      SINGLE_RESOLVER_TEST_WORKSPACE.layout,
    ),
  ];
  let channelDefinitions = new Map<string, ChannelDefinition>();
  const analysisChannelCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  let analysisChannelsCache: readonly ChannelDefinition[] | undefined;
  let catalogChannelDefinitions = new Map<string, ChannelDefinition>();
  let catalogSourceName = '';
  let channelIdAliases = new Map<string, string>();
  const unavailableChannelIds = new Set<string>();
  let channelDataSource: NumericChannelDataSource | undefined;
  let analysisSourceTimeRange: LogTimeRange | undefined;
  let analysisDataRevision = 0;
  let integritySource: LogSourceIdentity | undefined;
  let integrityDisposed = false;
  let integrityDiagnostics: readonly ParserDiagnostic[] | undefined;
  let integrityMarkers: readonly SourceIntegrityMarker[] = [];
  let showIntegrityMarkers = true;
  const renderIntegrityMarkers = (): void => {
    const markers = showIntegrityMarkers ? integrityMarkers : [];
    if (channelDataSource) {
      for (const runtime of paneRuntimes) runtime.graph.setSourceIntegrity(channelDataSource, markers);
    }
    timeline.setSourceIntegrity(markers);
  };
  const availabilityDiagnostics=new Map<string,readonly ParserDiagnostic[]>();
  let combinedIntegrityDiagnostics:readonly ParserDiagnostic[]=[];
  const publishDiagnostics = (value: readonly ParserDiagnostic[], expectedSource?: LogSourceIdentity): void => {
    if (integrityDisposed || (expectedSource !== undefined && expectedSource !== integritySource)) return;
    if (value !== integrityDiagnostics) {
      integrityDiagnostics = value;
      availabilityDiagnostics.clear();
      combinedIntegrityDiagnostics=value;
      integrityMarkers = sourceIntegrityMarkersFromDiagnostics(value);
    }
    renderIntegrityMarkers();
    parserContext = { ...parserContext, sourceRevision: analysisDataRevision };
    diagnostics.setDiagnostics(combinedIntegrityDiagnostics);
    collectAvailability();
  };
  const collectAvailability=():void=>{
    if(!isFileRecordingFormat(integritySource?.format) || !integrityDiagnostics || !channelDataSource || integrityDiagnostics.some(d=>d.code==='mlg-crc-validation-pending'||d.code==='mlg-crc-validation-failed'))return;
    let changed=false;
    for(const runtime of paneRuntimes) for(const trace of runtime.graph.getOverviewTraces()){
      if(availabilityDiagnostics.has(trace.channelId)||trace.range.startSampleIndex!==0||trace.range.values.length!==channelDataSource.sampleCount)continue;
      const events=projectChannelUnavailable(trace.range,trace.channelId,trace.channelName);
      availabilityDiagnostics.set(trace.channelId,events);changed ||= events.length>0;
    }
    if(!changed)return;
    combinedIntegrityDiagnostics=[...integrityDiagnostics,...[...availabilityDiagnostics.values()].flat()];
    integrityMarkers=sourceIntegrityMarkersFromDiagnostics(combinedIntegrityDiagnostics);
    renderIntegrityMarkers();
    diagnostics.setDiagnostics(combinedIntegrityDiagnostics);
  };
  let logMarkers: readonly LogMarker[] = [];
  let channelPerformanceListener: ((performance: LoggerChannelPerformance) => void) | undefined;
  let workspaceRestorePerformanceListener:
    ((performance: LoggerWorkspaceRestorePerformance) => void) | undefined;
  let workspaceMutationListener: (() => void) | undefined;
  let restoringWorkspaceState = false;

  const emitWorkspaceMutation = (): void => {
    if (!restoringWorkspaceState) workspaceMutationListener?.();
  };

  const headerTools = document.createElement('div');
  headerTools.className = 'logger-header-tools';
  const integrityToggle = document.createElement('button');
  integrityToggle.type = 'button';
  integrityToggle.className = 'graph-pane-action graph-diagnostic-markers';
  integrityToggle.textContent = 'Diagnostic markers';
  integrityToggle.setAttribute('aria-pressed', 'true');
  integrityToggle.addEventListener('click', () => {
    showIntegrityMarkers = !showIntegrityMarkers;
    integrityToggle.setAttribute('aria-pressed', String(showIntegrityMarkers));
    renderIntegrityMarkers();
  });

  const integrityPlacementSelect = document.createElement('select');
  integrityPlacementSelect.className = 'graph-diagnostic-placement';
  integrityPlacementSelect.setAttribute('aria-label', 'Diagnostic marker placement');
  integrityPlacementSelect.title = 'Diagnostic marker placement';
  integrityPlacementSelect.innerHTML = `
    <option value="auto">Auto</option>
    <option value="strip">Strip</option>
    <option value="inline">Inline</option>
  `;
  let integrityPlacement: DiagnosticMarkerPlacement = 'auto';
  const setDiagnosticMarkerPlacement = (placement: DiagnosticMarkerPlacement): void => {
    integrityPlacement = placement;
    integrityPlacementSelect.value = placement;
    for (const runtime of paneRuntimes) runtime.graph.setDiagnosticMarkerPlacement(placement);
  };
  integrityPlacementSelect.addEventListener('change', () => {
    const placement = integrityPlacementSelect.value;
    if (placement === 'auto' || placement === 'strip' || placement === 'inline') {
      setDiagnosticMarkerPlacement(placement);
      emitWorkspaceMutation();
    }
  });

  const layoutSelect = document.createElement('select');
  layoutSelect.className = 'graph-layout-select';
  layoutSelect.title = 'Graph workspace layout';
  layoutSelect.setAttribute('aria-label', 'Graph workspace layout');
  layoutSelect.innerHTML = `
    <option value="single">Single graph</option>
    <option value="dual">Dual · 2 graphs</option>
    <option value="grid4">2 × 2 · 4 graphs</option>
    <option value="grid5">2 × 3 · 5 graphs</option>
    <option value="grid6">3 × 2 · 6 graphs</option>
    <option value="freeform">Freeform · 5 graphs</option>
  `;

  const arrangeSelect = document.createElement('select');
  arrangeSelect.className = 'graph-arrange-select';
  arrangeSelect.title = 'Arrange freeform graph windows';
  arrangeSelect.setAttribute('aria-label', 'Arrange freeform graph windows');
  arrangeSelect.innerHTML = `
    <option value="rows">Horizontal rows</option>
    <option value="mosaic">Mosaic</option>
    <option value="columns">Columns</option>
    <option value="cascade">Cascade</option>
    <option value="custom" disabled>Custom</option>
  `;
  arrangeSelect.hidden = true;

  const clearPaneButton = document.createElement('button');
  clearPaneButton.type = 'button';
  clearPaneButton.className = 'graph-pane-action';
  clearPaneButton.textContent = 'Clear pane';
  clearPaneButton.title = 'Remove all channels from the active graph pane';

  const resetLayoutButton = document.createElement('button');
  resetLayoutButton.type = 'button';
  resetLayoutButton.className = 'graph-pane-action';
  resetLayoutButton.textContent = 'Reset layout';
  resetLayoutButton.title = 'Reset this workspace layout and freeform window positions';

  const resetChannelsButton=document.createElement('button');
  resetChannelsButton.type='button';resetChannelsButton.className='graph-pane-action graph-reset-starters';
  resetChannelsButton.textContent='Reset starter channels';resetChannelsButton.title='Replace all pane assignments in this workspace with up to four available starter channels per pane';

  const shortcutWrap = document.createElement('div');
  shortcutWrap.className = 'logger-shortcut-wrap';

  const shortcutButton = document.createElement('button');
  shortcutButton.type = 'button';
  shortcutButton.className = 'logger-shortcut-button';
  shortcutButton.textContent = '⌨';
  shortcutButton.title = 'Keyboard shortcuts';
  shortcutButton.setAttribute('aria-label', 'Keyboard shortcuts');
  shortcutButton.setAttribute('aria-expanded', 'false');

  const shortcutPopover = document.createElement('div');
  shortcutPopover.className = 'logger-shortcut-popover';
  shortcutPopover.hidden = true;
  shortcutPopover.innerHTML = `
    <div class="logger-shortcut-head">
      <strong>Logger keyboard shortcuts</strong>
      <small>Active when focus is not inside a control.</small>
    </div>
    <div class="logger-shortcut-list">
      <span><kbd>Space</kbd><em>Play / pause</em></span>
      <span><kbd>← / →</kbd><em>Step cursor</em></span>
      <span><kbd>A</kbd><em>Set analysis point A</em></span>
      <span><kbd>B</kbd><em>Set analysis point B</em></span>
      <span><kbd>F</kbd><em>Fit full recording</em></span>
      <span><kbd>M</kbd><em>Add marker at cursor</em></span>
      <span><kbd>S</kbd><em>Active pane channel statistics</em></span>
      <span><kbd>?</kbd><em>Show / hide this list</em></span>
    </div>
  `;

  shortcutWrap.append(shortcutButton, shortcutPopover);

  headerTools.append(
    valueSearch.element,
    layoutSelect,
    arrangeSelect,
    clearPaneButton,
    resetLayoutButton,
    resetChannelsButton,
    integrityToggle,
    integrityPlacementSelect,
  );

  const setShortcutPopoverOpen = (open: boolean): void => {
    shortcutPopover.hidden = !open;
    shortcutButton.setAttribute('aria-expanded', String(open));
  };

  shortcutButton.addEventListener('click', (event) => {
    event.stopPropagation();
    setShortcutPopoverOpen(Boolean(shortcutPopover.hidden));
  });
  shortcutPopover.addEventListener('click', (event) => event.stopPropagation());
  document.addEventListener('click', () => setShortcutPopoverOpen(false));

  const page = document.createElement('section');
  page.className = 'logger-page';
  page.setAttribute('aria-label', 'Logger and analyzer workspace');

  const workspaceRow = document.createElement('div');
  workspaceRow.className = 'workspace-row';

  const graphHost = document.createElement('main');
  graphHost.className = 'graph-workspace graph-workspace--single';

  const paneRuntimes = GRAPH_PANE_IDS.map((id, index) => {
    const graph = createGraphViewport();
    const windowElement = document.createElement('article');
    windowElement.className = 'graph-window';
    windowElement.dataset.paneId = id;

    const header = document.createElement('header');
    header.className = 'graph-pane-header';
    const title = document.createElement('strong');
    title.textContent = `Graph ${index + 1}`;
    const state = document.createElement('span');
    state.className = 'graph-pane-state';
    state.textContent = index === 0 ? 'ACTIVE' : '';

    const dragGrip = document.createElement('span');
    dragGrip.className = 'graph-pane-drag-grip';
    dragGrip.setAttribute('aria-hidden', 'true');

    const controls = document.createElement('span');
    controls.className = 'graph-pane-window-controls';

    const minimizeButton = document.createElement('button');
    minimizeButton.type = 'button';
    minimizeButton.className = 'graph-pane-window-button graph-pane-minimize';
    minimizeButton.textContent = '–';
    minimizeButton.title = 'Minimize graph window';

    const maximizeButton = document.createElement('button');
    maximizeButton.type = 'button';
    maximizeButton.className = 'graph-pane-window-button graph-pane-maximize';
    maximizeButton.textContent = '□';
    maximizeButton.title = 'Maximize graph window';

    controls.append(minimizeButton, maximizeButton);
    header.append(title, state, dragGrip, controls);

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'graph-pane-resize-handle';
    resizeHandle.title = 'Resize graph window';

    windowElement.append(header, graph.element, resizeHandle);
    graphHost.append(windowElement);

    return {
      id,
      graph,
      windowElement,
      stateElement: state,
      dragGrip,
      headerElement: header,
      minimizeButton,
      maximizeButton,
      resizeHandle,
      activeChannelIds: new Set<string>(),
    };
  });

  const sensorToggle = document.createElement('button');
  sensorToggle.type = 'button';
  sensorToggle.className = 'edge-toggle edge-toggle--sensor';
  sensorToggle.textContent = 'Hide sensors';
  sensorToggle.title = 'Hide Full Sensor List';

  sensorToggle.addEventListener('click', () => {
    const next = !inspector.isVisible();
    inspector.setVisible(next);
    workspaceRow.classList.toggle('workspace-row--inspector-hidden', !next);
    sensorToggle.textContent = next ? 'Hide sensors' : 'Show sensors';
    sensorToggle.title = next ? 'Hide Full Sensor List' : 'Show Full Sensor List';
    sensorToggle.setAttribute('aria-expanded', String(next));
  });
  sensorToggle.setAttribute('aria-expanded', 'true');

  workspaceRow.append(graphHost, inspector.element, sensorToggle);

  const timelineWrap = document.createElement('div');
  timelineWrap.className = 'timeline-wrap';

  const timelineToggle = document.createElement('button');
  timelineToggle.type = 'button';
  timelineToggle.className = 'edge-toggle edge-toggle--timeline';
  timelineToggle.textContent = 'Hide controls';
  timelineToggle.title = 'Collapse Timeline controls';
  timelineToggle.setAttribute('aria-expanded', 'true');

  timelineToggle.addEventListener('click', () => {
    const next = !timeline.isExpanded();
    timeline.setExpanded(next);
    timelineWrap.classList.toggle('timeline-wrap--compact', !next);
    timelineToggle.textContent = next ? 'Hide controls' : 'Show controls';
    timelineToggle.title = next ? 'Collapse Timeline controls' : 'Expand Timeline controls';
    timelineToggle.setAttribute('aria-expanded', String(next));
  });

  const activeWorkspace = (): GraphWorkspaceState | undefined =>
    workspaces.find((workspace) => workspace.id === activeWorkspaceId);

  const activePaneState = (): GraphPaneState | undefined => {
    const workspace = activeWorkspace();
    if (!workspace) return undefined;
    return workspace.panes.find((pane) => pane.id === workspace.activePaneId) ?? workspace.panes[0];
  };

  const activePaneRuntime = () => {
    const pane = activePaneState();
    return paneRuntimes.find((runtime) => runtime.id === pane?.id) ?? paneRuntimes[0];
  };

  const invalidateAnalysisChannels = (): void => { analysisChannelsCache = undefined; };

  const analysisChannels = (): readonly ChannelDefinition[] => {
    if (analysisChannelsCache) return analysisChannelsCache;
    analysisChannelsCache = [...channelDefinitions.values()]
      .filter((channel) => !unavailableChannelIds.has(channel.id))
      .sort((left, right) => analysisChannelCollator.compare(
        left.displayName || left.sourceName,
        right.displayName || right.sourceName,
      ));
    return analysisChannelsCache;
  };

  const activeDecodedChannels = (): readonly ChannelDefinition[] => {
    const runtime = activePaneRuntime();
    return runtime
      ? [...runtime.activeChannelIds].flatMap((id) => {
          const channel = channelDefinitions.get(id);
          return channel ? [channel] : [];
        })
      : [];
  };

  const activeAnalysisRanges = () => {
    const runtime = activePaneRuntime();
    if (!runtime) return undefined;
    return new Map(runtime.graph.getOverviewTraces().map((trace) => [
      trace.channelId,
      { range: trace.range, complete: false },
    ]));
  };

  rangeQualification.setEvaluator((referenceChannelId, conditions) => {
    if (analysisStartMs === undefined || analysisEndMs === undefined || analysisStartMs === analysisEndMs) return undefined;
    const channels = activeAnalysisRanges();
    if (!channels) return undefined;
    try {
      return qualifyNumericSamples({
        referenceChannelId,
        channels,
        conditions,
        timeRange: { startMs: analysisStartMs, endMs: analysisEndMs },
      });
    } catch {
      return undefined;
    }
  });

  rangeQualification.setEventEvaluator((referenceChannelId, conditions, eventOptions) => {
    if (analysisStartMs === undefined || analysisEndMs === undefined || analysisStartMs === analysisEndMs) return undefined;
    const channels = activeAnalysisRanges();
    if (!channels) return undefined;
    try {
      return findNumericEvents({
        referenceChannelId,
        channels,
        conditions,
        timeRange: { startMs: analysisStartMs, endMs: analysisEndMs },
        eventOptions,
      });
    } catch {
      return undefined;
    }
  });

  const analysisTrigger = timeline.element.querySelector<HTMLElement>('.timeline-analysis-context');
  if (analysisTrigger) {
    analysisTrigger.setAttribute('role', 'button');
    analysisTrigger.tabIndex = 0;
    analysisTrigger.title = 'Qualify samples or find events inside the selected A/B range';
    const openRangeAnalysis = (): void => {
      if (analysisStartMs === undefined || analysisEndMs === undefined || analysisStartMs === analysisEndMs) return;
      const channels = activeDecodedChannels();
      if (channels.length === 0) return;
      rangeQualification.setChannels(channels);
      rangeQualification.setRange(analysisStartMs, analysisEndMs);
      rangeQualification.open();
    };
    analysisTrigger.addEventListener('click', openRangeAnalysis);
    analysisTrigger.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openRangeAnalysis();
    });
  }

  const refreshWorkspaceSelector = (): void => {
    graphSelector.setWorkspaces(
      workspaces.map(({ id, name }) => ({ id, name })),
      activeWorkspaceId,
    );
  };

  const materializeInitialStarterWorkspace = (
    channels: readonly ChannelDefinition[],
    refreshSelector = true,
  ): void => {
    if (starterWorkspaceMaterialized || channels.length === 0) return;

    const seed = activeWorkspace();
    const seededViewport = seed?.viewport ? { ...seed.viewport } : undefined;
    const seededHistory = seed?.viewHistory.map((item) => ({ ...item })) ?? [];
    const seededHistoryIndex = seed?.viewHistoryIndex ?? -1;
    const seededCursorTimeMs = seed?.cursorTimeMs ?? timeline.getCursorTime();

    const layoutDefaults=resolveLoggerStarterPaneGroups(channels);
    workspaces = GENERIC_STARTER_WORKSPACE_TEMPLATES.map((template, index) => {
      const workspace = createInitialWorkspace(`graph-${index + 1}`, template.name, template.layout);
      const starter = materializeStarterWorkspace(template, channels, workspace.id,{},undefined,layoutDefaults).workspace;
      for (const resolvedPane of starter.panes ?? []) {
        const pane = workspace.panes.find((candidate) => candidate.id === resolvedPane.id);
        if (pane) pane.channelIds = [...resolvedPane.channelIds];
      }
      workspace.viewport = seededViewport ? { ...seededViewport } : undefined;
      workspace.cursorTimeMs = seededCursorTimeMs;
      workspace.viewHistory = seededHistory.map((item) => ({ ...item }));
      workspace.viewHistoryIndex = seededHistoryIndex;
      return workspace;
    });

    workspaceCounter = Math.max(workspaceCounter, workspaces.length);
    activeWorkspaceId = workspaces[0]?.id ?? '';
    starterWorkspaceMaterialized = true;
    if (refreshSelector) refreshWorkspaceSelector();
  };

  const createWorkspaceFromStarter = (
    template: StarterWorkspaceTemplate,
    workspaceId: string,
  ): GraphWorkspaceState => {
    const starter = materializeStarterWorkspace(template, [...channelDefinitions.values()], workspaceId).workspace;
    const panes = createEmptyPaneStates();
    for (const resolvedPane of starter.panes ?? []) {
      const pane = panes.find((candidate) => candidate.id === resolvedPane.id);
      if (pane) pane.channelIds = [...resolvedPane.channelIds];
    }
    return {
      id: workspaceId,
      name: template.name,
      layout: template.layout,
      activePaneId: panes[0]?.id ?? 'pane-1',
      panes,
      paneGeometry: freeformArrangement(DEFAULT_FREEFORM_ARRANGEMENT),
      minimizedPaneIds: [],
      maximizedPaneId: undefined,
      freeformArrange: DEFAULT_FREEFORM_ARRANGEMENT,
      viewport: viewport ? { ...viewport } : undefined,
      cursorTimeMs: timeline.getCursorTime(),
      viewHistory: viewport ? [{ ...viewport }] : [],
      viewHistoryIndex: viewport ? 0 : -1,
      lastHistoryMutationMs: 0,
    };
  };

  const channelIdentityOptions = () => ({
    knownChannelIds: new Set(channelDefinitions.keys()),
    aliases: channelIdAliases,
    iniCatalogActive: catalogChannelDefinitions.size > 0,
    limit: MAX_ACTIVE_WEB_TRACES,
  });

  const normalizePersistentChannelIds = (
    channelIds: readonly string[],
  ): string[] => normalizeWorkspaceChannelIds(channelIds, channelIdentityOptions());

  const renderablePersistentChannelIds = (
    channelIds: readonly string[],
  ): string[] => renderableWorkspaceChannelIds(channelIds, channelIdentityOptions());

  const syncPaneAssignedChannels = (
    runtime: (typeof paneRuntimes)[number],
    pane: GraphPaneState | undefined,
  ): void => {
    const assigned = renderablePersistentChannelIds(pane?.channelIds ?? [])
      .flatMap((id) => {
        const channel = channelDefinitions.get(id);
        return channel ? [channel] : [];
      })
      .slice(0, MAX_ACTIVE_WEB_TRACES);
    runtime.graph.setAssignedChannels(assigned);
  };

  interface ActivePaneSyncPerformance {
    readonly resolveMs: number;
    readonly assignedNormalizeMs: number;
    readonly inspectorActiveMs: number;
    readonly inspectorQueuedMs: number;
    readonly valueSearchMs: number;
    readonly assignedSyncMs: number;
    readonly overviewMs: number;
    readonly totalMs: number;
  }

  const syncActivePaneContext = (
    options: { readonly syncAssignedChannels?: boolean } = {},
  ): ActivePaneSyncPerformance => {
    const now = (): number => globalThis.performance?.now() ?? Date.now();
    const started = now();
    let stageStarted = started;
    const runtime = activePaneRuntime();
    const pane = activePaneState();
    const resolveMs = now() - stageStarted;

    stageStarted = now();
    const assignedIds = renderablePersistentChannelIds(pane?.channelIds ?? []);
    const assignedNormalizeMs = now() - stageStarted;

    stageStarted = now();
    inspector.setActiveChannels(assignedIds);
    const inspectorActiveMs = now() - stageStarted;

    stageStarted = now();
    inspector.setQueuedChannels([]);
    const inspectorQueuedMs = now() - stageStarted;

    stageStarted = now();
    valueSearch.setActiveChannels(
      runtime
        ? [...runtime.activeChannelIds].flatMap((id) => {
            const channel = channelDefinitions.get(id);
            return channel ? [channel] : [];
          })
        : [],
    );
    const valueSearchMs = now() - stageStarted;

    stageStarted = now();
    if (runtime && options.syncAssignedChannels !== false) syncPaneAssignedChannels(runtime, pane);
    const assignedSyncMs = now() - stageStarted;

    stageStarted = now();
    timeline.setOverviewContent(runtime?.graph.getOverviewTraces() ?? [], logMarkers);
    const overviewMs = now() - stageStarted;

    return {
      resolveMs, assignedNormalizeMs, inspectorActiveMs, inspectorQueuedMs,
      valueSearchMs, assignedSyncMs, overviewMs, totalMs: now() - started,
    };
  };

  const renderGraphLayout = (): void => {
    paneRuntimes.forEach(pane=>pane.graph.setHoverTime(undefined));
    const workspace = activeWorkspace();
    if (!workspace) return;

    const visibleCount = paneCountForLayout(workspace.layout);
    const activeIndex = workspace.panes.findIndex((pane) => pane.id === workspace.activePaneId);
    if (activeIndex < 0 || activeIndex >= visibleCount) workspace.activePaneId = workspace.panes[0]?.id ?? 'pane-1';

    resetChannelsButton.disabled = channelDefinitions.size === 0;
    layoutSelect.value = workspace.layout;
    arrangeSelect.hidden = workspace.layout !== 'freeform';
    arrangeSelect.value = workspace.freeformArrange;
    graphHost.className = `graph-workspace graph-workspace--${workspace.layout}`;

    paneRuntimes.forEach((runtime) => {
      runtime.graph.setDisplayMode('overlay');
    });

    paneRuntimes.forEach((runtime, index) => {
      const inLayout = index < visibleCount;
      if (!inLayout && runtime.activeChannelIds.size > 0) {
        runtime.graph.clearChannels({ render: false });
        runtime.activeChannelIds.clear();
      }
      const maximized = workspace.maximizedPaneId === runtime.id;
      const hiddenByMaximize = workspace.maximizedPaneId !== undefined && !maximized;
      const visible = inLayout && !hiddenByMaximize;
      const active = runtime.id === workspace.activePaneId;
      const minimized = workspace.layout === 'freeform'
        && workspace.minimizedPaneIds.includes(runtime.id)
        && !maximized;

      runtime.windowElement.hidden = !visible;
      runtime.windowElement.classList.toggle('graph-window--active', active);
      runtime.windowElement.classList.toggle('graph-window--minimized', minimized);
      runtime.windowElement.classList.toggle('graph-window--maximized', maximized);
      runtime.stateElement.textContent = active ? 'ACTIVE' : '';
      runtime.dragGrip.hidden = workspace.layout !== 'freeform';
      runtime.minimizeButton.hidden = workspace.layout !== 'freeform';
      runtime.maximizeButton.hidden = workspace.layout !== 'freeform';
      runtime.resizeHandle.hidden = workspace.layout !== 'freeform' || minimized || maximized;
      syncPaneAssignedChannels(runtime, workspace.panes[index]);
      runtime.minimizeButton.textContent = minimized ? '↥' : '–';
      runtime.minimizeButton.title = minimized ? 'Restore graph window' : 'Minimize graph window';
      runtime.maximizeButton.textContent = maximized ? '↙' : '□';
      runtime.maximizeButton.title = maximized ? 'Restore graph window' : 'Maximize graph window';

      if (workspace.layout === 'freeform' && inLayout) {
        const geometry = workspace.paneGeometry[runtime.id] ?? freeformArrangement(workspace.freeformArrange)[runtime.id];
        if (!geometry) {
          runtime.windowElement.style.removeProperty('left');
          runtime.windowElement.style.removeProperty('top');
          runtime.windowElement.style.removeProperty('width');
          runtime.windowElement.style.removeProperty('height');
        } else if (maximized) {
          runtime.windowElement.style.left = '0';
          runtime.windowElement.style.top = '0';
          runtime.windowElement.style.width = '100%';
          runtime.windowElement.style.height = '100%';
        } else {
          runtime.windowElement.style.left = `${geometry.x * 100}%`;
          runtime.windowElement.style.top = `${geometry.y * 100}%`;
          runtime.windowElement.style.width = `${geometry.width * 100}%`;
          runtime.windowElement.style.height = `${geometry.height * 100}%`;
        }
      } else {
        runtime.windowElement.style.removeProperty('left');
        runtime.windowElement.style.removeProperty('top');
        runtime.windowElement.style.removeProperty('width');
        runtime.windowElement.style.removeProperty('height');
      }
    });
  };

  const refreshViewHistoryState = (): void => {
    const workspace = activeWorkspace();
    timeline.setViewHistoryState(
      Boolean(workspace && workspace.viewHistoryIndex > 0),
      Boolean(workspace && workspace.viewHistoryIndex >= 0 && workspace.viewHistoryIndex < workspace.viewHistory.length - 1),
    );
  };

  const recordViewportHistory = (nextViewport: TimelineViewport, coalesce = false): void => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    const now = globalThis.performance?.now() ?? Date.now();
    const current = workspace.viewHistory[workspace.viewHistoryIndex];
    if (current && viewportEquals(current, nextViewport)) {
      refreshViewHistoryState();
      return;
    }

    if (coalesce && workspace.viewHistoryIndex > 0 && now - workspace.lastHistoryMutationMs < 300) {
      workspace.viewHistory[workspace.viewHistoryIndex] = { ...nextViewport };
    } else {
      workspace.viewHistory = workspace.viewHistory.slice(0, workspace.viewHistoryIndex + 1);
      workspace.viewHistory.push({ ...nextViewport });
      if (workspace.viewHistory.length > 40) workspace.viewHistory.shift();
      workspace.viewHistoryIndex = workspace.viewHistory.length - 1;
    }
    workspace.lastHistoryMutationMs = now;
    refreshViewHistoryState();
  };

  const saveCurrentWorkspace = (): void => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    workspace.viewport = viewport ? { ...viewport } : undefined;
    workspace.cursorTimeMs = timeline.getCursorTime();
  };

  const syncViewport = (
    nextViewport: TimelineViewport | undefined,
    historyMode: 'none' | 'record' | 'coalesce' = 'none',
    selectedTime?:number,
  ): void => {
    viewport = nextViewport;
    if(selectedTime!==undefined){previousCursorTimeMs=selectedTime;if(timeline.getCursorTime()!==selectedTime)timeline.setCursorTime(selectedTime);}
    timeline.setViewport(nextViewport);
    paneRuntimes.forEach((runtime) => runtime.graph.setViewport(nextViewport,selectedTime));
    const workspace = activeWorkspace();
    if (workspace){workspace.viewport = nextViewport ? { ...nextViewport } : undefined;if(selectedTime!==undefined)workspace.cursorTimeMs=selectedTime;}
    if (nextViewport && historyMode !== 'none') recordViewportHistory(nextViewport, historyMode === 'coalesce');
    else refreshViewHistoryState();
  };

  const setCursorWithoutFollow = (timeMs: number): void => {
    previousCursorTimeMs = timeMs;
    timeline.setCursorTime(timeMs);
    paneRuntimes.forEach((runtime) => runtime.graph.setCursorTime(timeMs));
    const workspace = activeWorkspace();
    if (workspace) workspace.cursorTimeMs = timeMs;
  };

  const centerCursorInViewport = (targetViewport: TimelineViewport): void => {
    setCursorWithoutFollow((targetViewport.visibleStartMs + targetViewport.visibleEndMs) / 2);
  };

  const applyViewportIntent = (intent: TimelineViewportIntent): void => {
    if (!viewport) return;
    const workspace = activeWorkspace();

    if (intent.type === 'history-back' || intent.type === 'history-forward') {
      if (!workspace) return;
      const delta = intent.type === 'history-back' ? -1 : 1;
      const nextIndex = workspace.viewHistoryIndex + delta;
      const historical = workspace.viewHistory[nextIndex];
      if (!historical) return;
      workspace.viewHistoryIndex = nextIndex;
      workspace.lastHistoryMutationMs = 0;
      syncViewport({ ...historical }, 'none');
      centerCursorInViewport(historical);
      refreshViewHistoryState();
      return;
    }

    let next = viewport;
    if (intent.type === 'fit') next = fitViewport(viewport);
    if (intent.type === 'zoom') {
      next = zoomViewport(viewport, intent.factor, intent.anchorMs);
      if (intent.centerCursor) next = centerViewportOn(next, intent.anchorMs);
    }
    if (intent.type === 'pan') next = panViewport(viewport, intent.deltaMs);
    if (intent.type === 'resize') next = resizeViewport(viewport, intent.edge, intent.edgeTimeMs);
    if (intent.type === 'range') {
      const startMs = Math.max(viewport.fullStartMs, Math.min(intent.startMs, intent.endMs));
      const endMs = Math.min(viewport.fullEndMs, Math.max(intent.startMs, intent.endMs));
      const fullSpan = Math.max(1, viewport.fullEndMs - viewport.fullStartMs);
      const requestedSpan = Math.max(1, endMs - startMs);
      const midpoint = (startMs + endMs) / 2;
      next = centerViewportOn(
        zoomViewport(fitViewport(viewport), requestedSpan / fullSpan, midpoint),
        midpoint,
      );
    }

    if (!viewportEquals(viewport, next)) {
      const historyMode = intent.type === 'pan' || intent.type === 'resize' ? 'coalesce' : 'record';
      syncViewport(next, historyMode,intent.type==='pan'&&intent.carryCursor?cursorAfterViewportPan(viewport,next,timeline.getCursorTime()):undefined);
    }
    if (intent.type !== 'fit' && intent.centerCursor) centerCursorInViewport(next);
  };

  const focusAnalysisTimes = (times: readonly number[]): void => {
    if (!viewport) return;
    const finite = [...new Set(times.filter((time) => Number.isFinite(time)))].sort((left, right) => left - right);
    if (finite.length === 0) return;
    const first = finite[0]!;
    const last = finite[finite.length - 1]!;
    const fullSpan = Math.max(1, viewport.fullEndMs - viewport.fullStartMs);
    const hitSpan = Math.max(0, last - first);
    const minimumSpan = Math.min(fullSpan, Math.max(500, fullSpan * 0.002));
    const desiredSpan = Math.min(fullSpan, Math.max(minimumSpan, hitSpan * 1.16));
    const midpoint = (first + last) / 2;
    let visibleStartMs = midpoint - desiredSpan / 2;
    let visibleEndMs = midpoint + desiredSpan / 2;
    if (visibleStartMs < viewport.fullStartMs) {
      visibleEndMs += viewport.fullStartMs - visibleStartMs;
      visibleStartMs = viewport.fullStartMs;
    }
    if (visibleEndMs > viewport.fullEndMs) {
      visibleStartMs -= visibleEndMs - viewport.fullEndMs;
      visibleEndMs = viewport.fullEndMs;
    }
    visibleStartMs = Math.max(viewport.fullStartMs, visibleStartMs);
    visibleEndMs = Math.min(viewport.fullEndMs, visibleEndMs);
    const nextViewport: TimelineViewport = { ...viewport, visibleStartMs, visibleEndMs };
    if (!viewportEquals(viewport, nextViewport)) syncViewport(nextViewport, 'record');
    setCursorWithoutFollow(first);
    emitWorkspaceMutation();
  };

  const setActivePane = (paneId: string, emit = true): void => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    const visibleCount = paneCountForLayout(workspace.layout);
    const paneIndex = workspace.panes.findIndex((pane) => pane.id === paneId);
    if (paneIndex < 0 || paneIndex >= visibleCount || workspace.activePaneId === paneId) return;
    workspace.activePaneId = paneId;
    renderGraphLayout();
    syncActivePaneContext();
    if (emit) emitWorkspaceMutation();
  };

  paneRuntimes.forEach((runtime) => {
    runtime.windowElement.addEventListener('pointerdown', () => setActivePane(runtime.id));
  });

  layoutSelect.addEventListener('change', () => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    workspace.layout = layoutSelect.value as GraphWorkspaceLayout;
    const visibleCount = paneCountForLayout(workspace.layout);
    const activeIndex = workspace.panes.findIndex((pane) => pane.id === workspace.activePaneId);
    if (activeIndex < 0 || activeIndex >= visibleCount) workspace.activePaneId = 'pane-1';
    renderGraphLayout();
    syncActivePaneContext();
    reconcileAssignedVisiblePaneChannels();
    emitWorkspaceMutation();
  });

  arrangeSelect.addEventListener('change', () => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    workspace.layout = 'freeform';
    workspace.freeformArrange = arrangeSelect.value as FreeformArrange;
    workspace.paneGeometry = freeformArrangement(workspace.freeformArrange);
    workspace.minimizedPaneIds = [];
    workspace.maximizedPaneId = undefined;
    renderGraphLayout();
    syncActivePaneContext();
    reconcileAssignedVisiblePaneChannels();
    emitWorkspaceMutation();
  });

  clearPaneButton.addEventListener('click', () => {
    const workspace = activeWorkspace();
    const pane = activePaneState();
    const runtime = activePaneRuntime();
    if (!workspace || !pane || !runtime) return;
    runtime.graph.clearChannels();
    runtime.activeChannelIds.clear();
    pane.channelIds = [];
    syncActivePaneContext();
    emitWorkspaceMutation();
  });

  resetLayoutButton.addEventListener('click', () => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    workspace.layout = 'single';
    workspace.activePaneId = 'pane-1';
    workspace.paneGeometry = freeformArrangement(DEFAULT_FREEFORM_ARRANGEMENT);
    workspace.minimizedPaneIds = [];
    workspace.maximizedPaneId = undefined;
    workspace.freeformArrange = DEFAULT_FREEFORM_ARRANGEMENT;
    renderGraphLayout();
    syncActivePaneContext();
    emitWorkspaceMutation();
  });

  resetChannelsButton.addEventListener('click',()=>{
    const workspace=activeWorkspace();if(!workspace||channelDefinitions.size===0)return;
    const starter=materializeStarterWorkspace(SINGLE_RESOLVER_TEST_WORKSPACE,[...channelDefinitions.values()],workspace.id).workspace;
    workspace.panes=normalizePaneStates(starter.panes,starter.channelIds);
    void restoreWorkspace(workspace.id,true).then(emitWorkspaceMutation);
  });

  const snapWithin = (value: number, candidates: readonly number[], threshold = 10): number => {
    let best = value;
    let bestDistance = threshold + 1;
    for (const candidate of candidates) {
      const distance = Math.abs(value - candidate);
      if (distance <= threshold && distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  };

  paneRuntimes.forEach((runtime) => {
    runtime.minimizeButton.addEventListener('click', (event) => {
      event.stopPropagation();
      const workspace = activeWorkspace();
      if (!workspace || workspace.layout !== 'freeform') return;
      setActivePane(runtime.id, false);
      if (workspace.minimizedPaneIds.includes(runtime.id)) {
        workspace.minimizedPaneIds = workspace.minimizedPaneIds.filter((id) => id !== runtime.id);
      } else {
        workspace.minimizedPaneIds = [...workspace.minimizedPaneIds, runtime.id];
        if (workspace.maximizedPaneId === runtime.id) workspace.maximizedPaneId = undefined;
      }
      renderGraphLayout();
      reconcileAssignedVisiblePaneChannels();
      emitWorkspaceMutation();
    });

    runtime.maximizeButton.addEventListener('click', (event) => {
      event.stopPropagation();
      const workspace = activeWorkspace();
      if (!workspace || workspace.layout !== 'freeform') return;
      setActivePane(runtime.id, false);
      workspace.minimizedPaneIds = workspace.minimizedPaneIds.filter((id) => id !== runtime.id);
      workspace.maximizedPaneId = workspace.maximizedPaneId === runtime.id ? undefined : runtime.id;
      renderGraphLayout();
      reconcileAssignedVisiblePaneChannels();
      emitWorkspaceMutation();
    });

    let drag:
      | {
          pointerId: number;
          startX: number;
          startY: number;
          startLeft: number;
          startTop: number;
          width: number;
          height: number;
        }
      | undefined;

    runtime.headerElement.addEventListener('pointerdown', (event) => {
      const workspace = activeWorkspace();
      if (
        workspace?.layout !== 'freeform'
        || workspace.maximizedPaneId
        || workspace.minimizedPaneIds.includes(runtime.id)
        || (event.target instanceof Element && event.target.closest('.graph-pane-window-button'))
      ) return;

      const hostRect = graphHost.getBoundingClientRect();
      const rect = runtime.windowElement.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: rect.left - hostRect.left,
        startTop: rect.top - hostRect.top,
        width: rect.width,
        height: rect.height,
      };
      runtime.headerElement.setPointerCapture(event.pointerId);
      setActivePane(runtime.id, false);
      workspace.freeformArrange = 'custom';
      arrangeSelect.value = 'custom';
      event.preventDefault();
    });

    runtime.headerElement.addEventListener('pointermove', (event) => {
      const workspace = activeWorkspace();
      if (!drag || event.pointerId !== drag.pointerId || workspace?.layout !== 'freeform') return;

      const hostRect = graphHost.getBoundingClientRect();
      const hostWidth = Math.max(1, hostRect.width);
      const hostHeight = Math.max(1, hostRect.height);
      let left = Math.max(0, Math.min(hostWidth - drag.width, drag.startLeft + event.clientX - drag.startX));
      let top = Math.max(0, Math.min(hostHeight - drag.height, drag.startTop + event.clientY - drag.startY));

      const xCandidates = [0, hostWidth - drag.width];
      const yCandidates = [0, hostHeight - drag.height];
      for (const other of paneRuntimes) {
        if (other.id === runtime.id || other.windowElement.hidden) continue;
        const otherRect = other.windowElement.getBoundingClientRect();
        const otherLeft = otherRect.left - hostRect.left;
        const otherTop = otherRect.top - hostRect.top;
        xCandidates.push(otherLeft, otherLeft + otherRect.width, otherLeft - drag.width, otherLeft + otherRect.width - drag.width);
        yCandidates.push(otherTop, otherTop + otherRect.height, otherTop - drag.height, otherTop + otherRect.height - drag.height);
      }
      left = snapWithin(left, xCandidates);
      top = snapWithin(top, yCandidates);

      workspace.paneGeometry[runtime.id] = {
        x: left / hostWidth,
        y: top / hostHeight,
        width: drag.width / hostWidth,
        height: drag.height / hostHeight,
      };
      runtime.windowElement.style.left = `${left}px`;
      runtime.windowElement.style.top = `${top}px`;
      runtime.windowElement.style.width = `${drag.width}px`;
      runtime.windowElement.style.height = `${drag.height}px`;
    });

    const endDrag = (event: PointerEvent): void => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag = undefined;
      emitWorkspaceMutation();
    };
    runtime.headerElement.addEventListener('pointerup', endDrag);
    runtime.headerElement.addEventListener('pointercancel', endDrag);

    let resizeDrag:
      | {
          pointerId: number;
          startX: number;
          startY: number;
          startWidth: number;
          startHeight: number;
          left: number;
          top: number;
        }
      | undefined;

    runtime.resizeHandle.addEventListener('pointerdown', (event) => {
      const workspace = activeWorkspace();
      if (workspace?.layout !== 'freeform' || workspace.maximizedPaneId) return;
      const hostRect = graphHost.getBoundingClientRect();
      const rect = runtime.windowElement.getBoundingClientRect();
      workspace.freeformArrange = 'custom';
      arrangeSelect.value = 'custom';
      resizeDrag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: rect.width,
        startHeight: rect.height,
        left: rect.left - hostRect.left,
        top: rect.top - hostRect.top,
      };
      runtime.resizeHandle.setPointerCapture(event.pointerId);
      setActivePane(runtime.id, false);
      event.preventDefault();
      event.stopPropagation();
    });

    runtime.resizeHandle.addEventListener('pointermove', (event) => {
      const workspace = activeWorkspace();
      if (!resizeDrag || event.pointerId !== resizeDrag.pointerId || workspace?.layout !== 'freeform') return;

      const hostRect = graphHost.getBoundingClientRect();
      const hostWidth = Math.max(1, hostRect.width);
      const hostHeight = Math.max(1, hostRect.height);
      let width = clampPaneResize(resizeDrag.startWidth + event.clientX - resizeDrag.startX,hostWidth - resizeDrag.left,190);
      let height = clampPaneResize(resizeDrag.startHeight + event.clientY - resizeDrag.startY,hostHeight - resizeDrag.top,120);

      const rightCandidates = [hostWidth];
      const bottomCandidates = [hostHeight];
      for (const other of paneRuntimes) {
        if (other.id === runtime.id || other.windowElement.hidden) continue;
        const otherRect = other.windowElement.getBoundingClientRect();
        rightCandidates.push(otherRect.left - hostRect.left, otherRect.right - hostRect.left);
        bottomCandidates.push(otherRect.top - hostRect.top, otherRect.bottom - hostRect.top);
      }
      width = snapWithin(resizeDrag.left + width, rightCandidates) - resizeDrag.left;
      height = snapWithin(resizeDrag.top + height, bottomCandidates) - resizeDrag.top;
      width = clampPaneResize(width,hostWidth - resizeDrag.left,190);
      height = clampPaneResize(height,hostHeight - resizeDrag.top,120);

      workspace.paneGeometry[runtime.id] = {
        x: resizeDrag.left / hostWidth,
        y: resizeDrag.top / hostHeight,
        width: width / hostWidth,
        height: height / hostHeight,
      };
      runtime.windowElement.style.width = `${width}px`;
      runtime.windowElement.style.height = `${height}px`;
    });

    const endResize = (event: PointerEvent): void => {
      if (!resizeDrag || event.pointerId !== resizeDrag.pointerId) return;
      resizeDrag = undefined;
      emitWorkspaceMutation();
    };
    runtime.resizeHandle.addEventListener('pointerup', endResize);
    runtime.resizeHandle.addEventListener('pointercancel', endResize);
  });

  const restoreWorkspace = async (workspaceId: string, force = false): Promise<void> => {
    const now = (): number => globalThis.performance?.now() ?? Date.now();
    const restoreStarted = now();
    const target = workspaces.find((workspace) => workspace.id === workspaceId);
    if (!target || (target.id === activeWorkspaceId && !force)) {
      renderGraphLayout();
      syncActivePaneContext();
      reconcileAssignedVisiblePaneChannels();
      return;
    }

    if (!force) saveCurrentWorkspace();
    const prepareStarted = now();
    let prepareStageStarted = prepareStarted;
    const generation = ++workspaceGeneration;
    activeWorkspaceId = target.id;
    refreshWorkspaceSelector();
    refreshViewHistoryState();
    const prepareStateMs = now() - prepareStageStarted;

    prepareStageStarted = now();
    paneRuntimes.forEach((runtime) => {
      runtime.graph.clearChannels({ render: false });
      runtime.activeChannelIds.clear();
    });
    inspector.setActiveChannels([]);
    inspector.setQueuedChannels([]);
    valueSearch.setActiveChannels([]);
    timeline.setOverviewContent([], logMarkers);
    const prepareClearMs = now() - prepareStageStarted;

    prepareStageStarted = now();
    renderGraphLayout();
    const prepareLayoutMs = now() - prepareStageStarted;

    prepareStageStarted = now();
    if (target.viewport) syncViewport({ ...target.viewport });
    setCursorWithoutFollow(target.cursorTimeMs);
    const prepareViewportMs = now() - prepareStageStarted;

    prepareStageStarted = now();
    const visibleCount = paneCountForLayout(target.layout);
    const paneRequests = paneRuntimes.slice(0, visibleCount).map((runtime, index) => {
      const pane = target.panes[index];
      const normalizedIds = pane ? normalizePersistentChannelIds(pane.channelIds) : [];
      const assignedIds = renderablePersistentChannelIds(normalizedIds);
      if (pane && channelIdAliases.size > 0) pane.channelIds = [...assignedIds];
      const requestedIds = channelDataSource
        ? assignedIds.filter((channelId) => channelDefinitions.has(channelId) && !unavailableChannelIds.has(channelId))
        : [];
      return { runtime, pane, assignedIds, requestedIds };
    });

    const preparePaneRequestsMs = now() - prepareStageStarted;
    prepareStageStarted = now();
    const uniqueRequestedIds = [...new Set(paneRequests.flatMap((request) => request.requestedIds))];
    const batchRequestedIds = uniqueRequestedIds;
    const prepareBatchPlanMs = now() - prepareStageStarted;
    const prepareMs = now() - prepareStarted;
    let sharedBatchMs = 0;
    let sharedBatchCacheHit = true;
    let sharedBatchRanges: ReadonlyMap<string, NumericChannelRange> | undefined;
    let sharedPhysicalReadCount = 0;
    let sharedPhysicalBytesRead = 0;
    let sharedPhysicalReadMs = 0;
    if (visibleCount > 1 && uniqueRequestedIds.length > 0 && channelDataSource?.readChannelsRange) {
      const batchStarted = globalThis.performance?.now() ?? Date.now();
      try {
        const batch = await channelDataSource.readChannelsRange(batchRequestedIds, 0, channelDataSource.sampleCount);
        const batchElapsed = (globalThis.performance?.now() ?? Date.now()) - batchStarted;
        sharedBatchMs = batchElapsed;
        sharedBatchRanges = batch.ranges;
        sharedBatchCacheHit = batch.performance.cacheHitChannelIds.length === batchRequestedIds.length;
        sharedPhysicalReadCount = batch.performance.physicalReadCount;
        sharedPhysicalBytesRead = batch.performance.physicalBytesRead;
        sharedPhysicalReadMs = batch.performance.physicalReadMs;
        if (generation !== workspaceGeneration || activeWorkspaceId !== target.id) return;

        channelPerformanceListener?.({
          channelId: '__multi-pane-restore__',
          channelName: `Multi-pane restore (${uniqueRequestedIds.length} channels)`,
          phase: 'full',
          startSampleIndex: 0,
          requestedSampleCount: channelDataSource.sampleCount,
          totalMs: batchElapsed,
          readDecodeMs: batchElapsed,
          scaleMs: 0,
          renderMs: 0,
          sampleCount: channelDataSource.sampleCount,
          batchSize: batchRequestedIds.length,
          cacheHit: batch.performance.cacheHitChannelIds.length === batchRequestedIds.length,
          physicalReadCount: batch.performance.physicalReadCount,
          physicalBytesRead: batch.performance.physicalBytesRead,
          physicalReadMs: batch.performance.physicalReadMs,
        });
      } catch {
        sharedBatchMs = (globalThis.performance?.now() ?? Date.now()) - batchStarted;
        sharedBatchRanges = undefined;
        sharedBatchCacheHit = false;
        sharedPhysicalReadCount = 0;
        sharedPhysicalBytesRead = 0;
        sharedPhysicalReadMs = 0;
      }
    }

    const activationStarted = now();
    let activationGraphTotalMs = 0;
    let activationChannelLookupMs = 0;
    let activationStatisticsScaleMs = 0;
    let activationTraceRegistrationMs = 0;
    let activationReadoutMs = 0;
    let activationCursorMs = 0;
    let activationDrawMs = 0;
    let activationEnvelopeMs = 0;
    let activationDrawSetupMs = 0;
    let activationDrawTraceMs = 0;
    let activationDrawOverlayMs = 0;
    let activationToggleDispatchMaxMs = 0;
    let activationLoadPendingMaxMs = 0;
    let activationToggleAwaitMaxMs = 0;
    let activationApplyResultsMaxMs = 0;
    const activationScheduleStarted = now();
    const loads = paneRequests.map(async ({ runtime, pane, assignedIds, requestedIds }) => {
      if (!pane || requestedIds.length === 0) return;

      if (sharedBatchRanges) {
        const preloaded = new Map<string, NumericChannelRange>();
        for (const channelId of requestedIds) {
          const range = sharedBatchRanges.get(channelId);
          if (range) preloaded.set(channelId, range);
        }
        if (preloaded.size === requestedIds.length) {
          const activation = runtime.graph.activatePreloadedChannels(preloaded);
          const graphPerformance = activation.performance;
          activationGraphTotalMs += graphPerformance.totalMs;
          activationChannelLookupMs += graphPerformance.channelLookupMs;
          activationStatisticsScaleMs += graphPerformance.statisticsScaleMs;
          activationTraceRegistrationMs += graphPerformance.traceRegistrationMs;
          activationReadoutMs += graphPerformance.readoutMs;
          activationCursorMs += graphPerformance.cursorMs;
          activationDrawMs += graphPerformance.drawMs;
          activationEnvelopeMs += graphPerformance.envelopeMs;
          activationDrawSetupMs += graphPerformance.drawSetupMs;
          activationDrawTraceMs += graphPerformance.drawTraceMs;
          activationDrawOverlayMs += graphPerformance.drawOverlayMs;
          runtime.activeChannelIds.clear();
          activation.activatedChannelIds.forEach((channelId) => runtime.activeChannelIds.add(channelId));
          pane.channelIds = [...assignedIds];
          return;
        }
      }

      const toggleDispatchStarted = now();
      const activations = requestedIds.map((channelId) => runtime.graph.toggleChannel(channelId));
      activationToggleDispatchMaxMs = Math.max(activationToggleDispatchMaxMs, now() - toggleDispatchStarted);
      const loadPendingStarted = now();
      runtime.graph.loadPendingChannels();
      activationLoadPendingMaxMs = Math.max(activationLoadPendingMaxMs, now() - loadPendingStarted);
      const toggleAwaitStarted = now();
      const results = await Promise.all(activations);
      activationToggleAwaitMaxMs = Math.max(activationToggleAwaitMaxMs, now() - toggleAwaitStarted);
      if (generation !== workspaceGeneration || activeWorkspaceId !== target.id) return;

      const applyResultsStarted = now();
      runtime.activeChannelIds.clear();
      requestedIds.forEach((channelId, resultIndex) => {
        if (results[resultIndex]) runtime.activeChannelIds.add(channelId);
      });
      pane.channelIds = [...assignedIds];
      activationApplyResultsMaxMs = Math.max(activationApplyResultsMaxMs, now() - applyResultsStarted);
    });
    const activationScheduleMs = now() - activationScheduleStarted;

    const activationAwaitStarted = now();
    await Promise.all(loads);
    collectAvailability();
    const activationAwaitMs = now() - activationAwaitStarted;
    const activationMs = now() - activationStarted;
    if (generation !== workspaceGeneration || activeWorkspaceId !== target.id) return;
    const finalSyncStarted = now();
    const finalSyncPerformance = syncActivePaneContext({ syncAssignedChannels: false });
    reconcileAssignedVisiblePaneChannels({ syncContextOnNoMissing: false });
    const finalSyncMs = now() - finalSyncStarted;
    workspaceRestorePerformanceListener?.({
      totalMs: now() - restoreStarted,
      prepareMs,
      prepareStateMs,
      prepareClearMs,
      prepareLayoutMs,
      prepareViewportMs,
      preparePaneRequestsMs,
      prepareBatchPlanMs,
      sharedBatchMs,
      activationMs,
      activationScheduleMs,
      activationAwaitMs,
      activationToggleDispatchMaxMs,
      activationLoadPendingMaxMs,
      activationToggleAwaitMaxMs,
      activationApplyResultsMaxMs,
      activationGraphTotalMs,
      activationChannelLookupMs,
      activationStatisticsScaleMs,
      activationTraceRegistrationMs,
      activationReadoutMs,
      activationCursorMs,
      activationDrawMs,
      activationEnvelopeMs,
      activationDrawSetupMs,
      activationDrawTraceMs,
      activationDrawOverlayMs,
      finalSyncMs,
      finalSyncResolveMs: finalSyncPerformance.resolveMs,
      finalSyncAssignedNormalizeMs: finalSyncPerformance.assignedNormalizeMs,
      finalSyncInspectorActiveMs: finalSyncPerformance.inspectorActiveMs,
      finalSyncInspectorQueuedMs: finalSyncPerformance.inspectorQueuedMs,
      finalSyncValueSearchMs: finalSyncPerformance.valueSearchMs,
      finalSyncAssignedSyncMs: finalSyncPerformance.assignedSyncMs,
      finalSyncOverviewMs: finalSyncPerformance.overviewMs,
      visiblePaneCount: visibleCount,
      assignedChannelCount: paneRequests.reduce((sum, request) => sum + request.assignedIds.length, 0),
      requestedChannelCount: paneRequests.reduce((sum, request) => sum + request.requestedIds.length, 0),
      uniqueRequestedChannelCount: uniqueRequestedIds.length,
      cacheHit: sharedBatchCacheHit,
      physicalReadCount: sharedPhysicalReadCount,
      physicalBytesRead: sharedPhysicalBytesRead,
      physicalReadMs: sharedPhysicalReadMs,
    });
  };

  const reconcileAssignedVisiblePaneChannels = (
    options: { readonly syncContextOnNoMissing?: boolean } = {},
  ): void => {
    const workspace = activeWorkspace();
    if (!workspace || !channelDataSource) return;
    const visibleCount = paneCountForLayout(workspace.layout);
    for (const runtime of paneRuntimes.slice(0, visibleCount)) {
      if (!runtime.windowElement.hidden) reconcileAssignedPaneChannels(runtime, options);
    }
  };

  const reconcileAssignedPaneChannels = (
    runtime: (typeof paneRuntimes)[number],
    options: { readonly syncContextOnNoMissing?: boolean } = {},
  ): void => {
    const workspace = activeWorkspace();
    const pane = workspace?.panes.find((candidate) => candidate.id === runtime.id);
    if (!pane || !channelDataSource) return;

    const assignedIds = renderablePersistentChannelIds(pane.channelIds).filter(
      (channelId) => channelDefinitions.has(channelId) && !unavailableChannelIds.has(channelId),
    );
    const missingIds: string[] = [];
    for (const channelId of assignedIds) {
      if (runtime.graph.hasActiveChannel(channelId)) {
        runtime.activeChannelIds.add(channelId);
        continue;
      }
      runtime.activeChannelIds.delete(channelId);
      if (!runtime.graph.hasPendingChannel(channelId)) missingIds.push(channelId);
    }

    if (missingIds.length === 0) {
      if (options.syncContextOnNoMissing !== false) syncActivePaneContext();
      return;
    }
    const activations = missingIds.map((channelId) => runtime.graph.toggleChannel(channelId));
    runtime.graph.loadPendingChannels();
    void Promise.all(activations).then((results) => {
      missingIds.forEach((channelId, index) => {
        if (results[index] || runtime.graph.hasActiveChannel(channelId)) runtime.activeChannelIds.add(channelId);
      });
      syncActivePaneContext();
    });
  };

  inspector.onChannelToggled((channelId) => {
    const runtime = activePaneRuntime();
    const pane = activePaneState();
    if (!runtime || !pane || !channelDefinitions.has(channelId)) return;

    const currentAssignedIds = renderablePersistentChannelIds(pane.channelIds);
    if (currentAssignedIds.length !== pane.channelIds.length) pane.channelIds = [...currentAssignedIds];

    if (pane.channelIds.includes(channelId)) {
      pane.channelIds = pane.channelIds.filter((id) => id !== channelId);
      syncPaneAssignedChannels(runtime, pane);
      runtime.graph.deactivateChannel(channelId);
      runtime.activeChannelIds.delete(channelId);
      syncActivePaneContext();
      emitWorkspaceMutation();
      return;
    }

    if (pane.channelIds.length >= MAX_ACTIVE_WEB_TRACES) return;
    pane.channelIds = [...pane.channelIds, channelId];
    syncPaneAssignedChannels(runtime, pane);
    syncActivePaneContext();
    emitWorkspaceMutation();

    if (!channelDataSource || unavailableChannelIds.has(channelId)) return;
    void runtime.graph.toggleChannel(channelId).then((active) => {
      const latestPane = activePaneState();
      if (active && latestPane?.id === pane.id && latestPane.channelIds.includes(channelId)) {
        runtime.activeChannelIds.add(channelId);
      } else if (!latestPane?.channelIds.includes(channelId)) {
        runtime.graph.deactivateChannel(channelId);
        runtime.activeChannelIds.delete(channelId);
      }
      syncActivePaneContext();
    });
  });

  inspector.onLoadSelected(() => {
    const runtime = activePaneRuntime();
    if (!runtime) return;
    runtime.graph.loadPendingChannels();
    window.setTimeout(() => reconcileAssignedPaneChannels(runtime), 0);
  });

  inspector.onAddFiltered((channelIds) => {
    const runtime = activePaneRuntime();
    const pane = activePaneState();
    if (!runtime || !pane) return;

    const currentAssignedIds = renderablePersistentChannelIds(pane.channelIds);
    if (currentAssignedIds.length !== pane.channelIds.length) pane.channelIds = [...currentAssignedIds];

    const remaining = Math.max(0, MAX_ACTIVE_WEB_TRACES - pane.channelIds.length);
    const assignedIds = channelIds
      .filter((channelId) => channelDefinitions.has(channelId) && !pane.channelIds.includes(channelId))
      .slice(0, remaining);
    if (assignedIds.length === 0) return;

    pane.channelIds = [...pane.channelIds, ...assignedIds];
    syncPaneAssignedChannels(runtime, pane);
    syncActivePaneContext();
    emitWorkspaceMutation();

    if (!channelDataSource) return;
    const requestedIds = assignedIds.filter((channelId) => !unavailableChannelIds.has(channelId));
    if (requestedIds.length === 0) return;
    const activations = requestedIds.map((channelId) => runtime.graph.toggleChannel(channelId));
    runtime.graph.loadPendingChannels();
    void Promise.all(activations).then((results) => {
      requestedIds.forEach((channelId, index) => {
        if (results[index]) runtime.activeChannelIds.add(channelId);
      });
      syncActivePaneContext();
    });
  });

  const refreshSelectedChannelStatistics = (): void => {
    analysisRangeStatisticsDirty = false;
    const channelId = inspector.getSelectedDetailsChannelId();
    if (!channelId) return;
    const channel = channelDefinitions.get(channelId);
    const statistics = activePaneRuntime()?.graph.getChannelStatistics(channelId);
    if (!channel || !statistics) {
      inspector.setChannelStatistics(undefined);
      return;
    }
    inspector.setChannelStatistics({
      channelId,
      title: channel.displayName || channel.sourceName,
      unit: channel.unit,
      category: channel.category,
      current: statistics.current,
      full: statistics.full,
      visible: statistics.visible,
      selected: statistics.selected,
    });
  };

  inspector.onChannelDetailsRequested(() => {
    refreshSelectedChannelStatistics();
  });

  paneRuntimes.forEach((runtime) => {
    runtime.graph.onPendingChannelsChanged((channelIds) => {
      if (runtime.id === activeWorkspace()?.activePaneId) inspector.setQueuedChannels(channelIds);
    });

    runtime.graph.onChannelPerformance((performance) => {
      const channel = channelDefinitions.get(performance.channelId);
      channelPerformanceListener?.({ ...performance, channelName: channel?.sourceName ?? performance.channelId });
      if (!restoringWorkspaceState && runtime.id === activeWorkspace()?.activePaneId) {
        timeline.setOverviewContent(runtime.graph.getOverviewTraces(), logMarkers);
      }
      const workspace = activeWorkspace();
      const paneIndex = workspace?.panes.findIndex((pane) => pane.id === runtime.id) ?? -1;
      const inLayout = workspace !== undefined && paneIndex >= 0 && paneIndex < paneCountForLayout(workspace.layout);
      if (!inLayout) {
        runtime.graph.clearChannels({ render: false });
        runtime.activeChannelIds.clear();
        return;
      }
      collectAvailability();
      window.setTimeout(() => reconcileAssignedPaneChannels(runtime), 0);
    });

    runtime.graph.onHoverTime(time=>{for(const pane of paneRuntimes)pane.graph.setHoverTime(!pane.windowElement.hidden&&!pane.windowElement.classList.contains('graph-window--minimized')?time:undefined);});

    runtime.graph.onCursorValues((values) => {
      if (runtime.id !== activeWorkspace()?.activePaneId) return;
      const displayValues = values.flatMap((item) => {
        const channel = channelDefinitions.get(item.channelId);
        if (!channel) return [];
        return [{ channelId: item.channelId, value: formatInspectorChannelValue(channel, item.value) }];
      });
      inspector.setChannelValues(displayValues);
    });

    runtime.graph.onZoom((factor, anchorMs) => applyViewportIntent({ type: 'zoom', factor, anchorMs }));
    runtime.graph.onSeekTime(time=>timeline.seekTime(time));
    runtime.graph.onPan((deltaMs) => applyViewportIntent({ type: 'pan', deltaMs,carryCursor:true }));
  });

  timeline.onCursorChange((timeMs) => {
    if (viewport) {
      const nextViewport = followCursor(viewport, previousCursorTimeMs, timeMs);
      if (!viewportEquals(viewport, nextViewport)){syncViewport(nextViewport,'none',timeMs);return;}
    }
    previousCursorTimeMs = timeMs;
    paneRuntimes.forEach((runtime) => runtime.graph.setCursorTime(timeMs));
    const workspace = activeWorkspace();
    if (workspace) workspace.cursorTimeMs = timeMs;
  });
  timeline.onViewportIntent(applyViewportIntent);
  timeline.onAnnotationChange(({ aTimeMs, bTimeMs }) => {
    analysisStartMs = aTimeMs;
    analysisEndMs = bTimeMs;
    paneRuntimes.forEach((runtime) => runtime.graph.setAnalysisRange(aTimeMs, bTimeMs));
    rangeQualification.setRange(aTimeMs, bTimeMs);
    if (page.hidden) analysisRangeStatisticsDirty = true;
    else refreshSelectedChannelStatistics();
  });

  valueSearch.onJump((timeMs) => {
    if (viewport) {
      const centered = centerViewportOn(viewport, timeMs);
      if (!viewportEquals(viewport, centered)) syncViewport(centered);
    }
    setCursorWithoutFollow(timeMs);
  });

  const showActivePaneStatistics = (): void => {
    const runtime = activePaneRuntime();
    const channelId = runtime?.activeChannelIds.values().next().value as string | undefined;
    if (!runtime || !channelId) return;
    const channel = channelDefinitions.get(channelId);
    const statistics = runtime.graph.getChannelStatistics(channelId);
    if (!channel || !statistics) return;
    inspector.setChannelStatistics({
      channelId,
      title: channel.displayName || channel.sourceName,
      unit: channel.unit,
      category: channel.category,
      current: statistics.current,
      full: statistics.full,
      visible: statistics.visible,
      selected: statistics.selected,
    });
  };

  const shortcutTargetIsInteractive = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest('input, textarea, select, button, [contenteditable="true"], [role="dialog"]'));
  };

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !shortcutPopover.hidden) {
      setShortcutPopoverOpen(false);
      return;
    }
    if (shortcutTargetIsInteractive(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const key = event.key.toLowerCase();
    if (event.repeat && key !== 'arrowleft' && key !== 'arrowright') return;

    let handled = true;
    switch (key) {
      case ' ':
      case 'spacebar': timeline.togglePlayback(); break;
      case 'arrowleft': timeline.stepCursor(-1); break;
      case 'arrowright': timeline.stepCursor(1); break;
      case 'a': if (event.shiftKey) { handled = false; break; } timeline.setAnalysisBoundary('a'); break;
      case 'b': if (event.shiftKey) { handled = false; break; } timeline.setAnalysisBoundary('b'); break;
      case 'f': if (event.shiftKey) { handled = false; break; } applyViewportIntent({ type: 'fit' }); break;
      case 'm': if (event.shiftKey) { handled = false; break; } timeline.addUserMarker(); break;
      case 's': if (event.shiftKey) { handled = false; break; } showActivePaneStatistics(); break;
      case '?': setShortcutPopoverOpen(Boolean(shortcutPopover.hidden)); break;
      default: handled = false;
    }

    if (handled) event.preventDefault();
  });

  timeline.onWorkspaceMutation(emitWorkspaceMutation);
  inspector.onWorkspaceMutation(emitWorkspaceMutation);

  graphSelector.onSelect((workspaceId) => {
    void restoreWorkspace(workspaceId);
  });

  graphSelector.onCreate((templateId) => {
    saveCurrentWorkspace();
    workspaceCounter += 1;
    const workspaceId = `graph-${workspaceCounter}`;
    const template = templateId ? starterWorkspaceTemplate(templateId) : undefined;
    const workspace: GraphWorkspaceState = template
      ? createWorkspaceFromStarter(template, workspaceId)
      : {
          id: workspaceId,
          name: `Graph ${workspaceCounter}`,
          layout: 'single',
          activePaneId: 'pane-1',
          panes: createEmptyPaneStates(),
          paneGeometry: freeformArrangement(DEFAULT_FREEFORM_ARRANGEMENT),
          minimizedPaneIds: [],
          maximizedPaneId: undefined,
          freeformArrange: DEFAULT_FREEFORM_ARRANGEMENT,
          viewport: viewport ? { ...viewport } : undefined,
          cursorTimeMs: timeline.getCursorTime(),
          viewHistory: viewport ? [{ ...viewport }] : [],
          viewHistoryIndex: viewport ? 0 : -1,
          lastHistoryMutationMs: 0,
        };
    workspaces.push(workspace);
    void restoreWorkspace(workspace.id).then(emitWorkspaceMutation);
  });

  graphSelector.onRename(() => {
    const workspace = activeWorkspace();
    if (!workspace) return;
    const entered = window.prompt('Graph workspace name', workspace.name);
    if (entered === null) return;
    const name = entered.trim();
    if (!name) return;
    workspace.name = name;
    refreshWorkspaceSelector();
    emitWorkspaceMutation();
  });

  graphSelector.onDuplicate(() => {
    const source = activeWorkspace();
    if (!source) return;
    saveCurrentWorkspace();
    workspaceCounter += 1;
    const duplicate: GraphWorkspaceState = {
      id: `graph-${workspaceCounter}`,
      name: `${source.name} copy`,
      layout: source.layout,
      activePaneId: source.activePaneId,
      panes: source.panes.map((pane) => ({ id: pane.id, channelIds: [...pane.channelIds] })),
      paneGeometry: structuredClone(source.paneGeometry),
      minimizedPaneIds: [...source.minimizedPaneIds],
      maximizedPaneId: source.maximizedPaneId,
      freeformArrange: source.freeformArrange,
      viewport: source.viewport ? { ...source.viewport } : undefined,
      cursorTimeMs: source.cursorTimeMs,
      viewHistory: source.viewHistory.map((item) => ({ ...item })),
      viewHistoryIndex: source.viewHistoryIndex,
      lastHistoryMutationMs: 0,
    };
    workspaces.push(duplicate);
    void restoreWorkspace(duplicate.id).then(emitWorkspaceMutation);
  });

  graphSelector.onDelete(() => {
    const deletedIndex = workspaces.findIndex((workspace) => workspace.id === activeWorkspaceId);
    if (deletedIndex < 0) return;
    const nextIndex = Math.max(0, deletedIndex - 1);
    workspaces.splice(deletedIndex, 1);
    if (workspaces.length === 0) {
      workspaceCounter += 1;
      workspaces.push(createInitialWorkspace(`graph-${workspaceCounter}`, `Graph ${workspaceCounter}`));
    }
    const next = workspaces[Math.min(nextIndex, workspaces.length - 1)];
    if (!next) return;
    activeWorkspaceId = '';
    void restoreWorkspace(next.id).then(emitWorkspaceMutation);
  });

  timelineWrap.append(timeline.element, timelineToggle);
  page.append(workspaceRow, timelineWrap, rangeQualification.element);

  const setChannelCatalog = (
    channels: readonly ChannelDefinition[],
    sourceName: string,
  ): void => {
    catalogChannelDefinitions = new Map(channels.map((channel) => [channel.id, channel]));
    catalogSourceName = sourceName;

    if (!channelDataSource) {
      graphSelector.setTemplates(availableStarterWorkspaceTemplates(channels));
      graphSelector.setEnabled(loggerWorkspaceEditingAvailable(channels.length));
      channelDefinitions = new Map(catalogChannelDefinitions);
      unavailableChannelIds.clear();
      for (const channel of channels) unavailableChannelIds.add(channel.id);
      materializeInitialStarterWorkspace(channels);
      invalidateAnalysisChannels();
      inspector.setCatalogChannels(channels, sourceName);
      paneRuntimes.forEach((runtime, index) => {
        syncPaneAssignedChannels(runtime, activeWorkspace()?.panes[index]);
      });
      renderGraphLayout();
      syncActivePaneContext();
    }
  };

  const clearChannelCatalog = (): void => {
    catalogChannelDefinitions.clear();
    catalogSourceName = '';
    if (!channelDataSource) {
      graphSelector.setTemplates(availableStarterWorkspaceTemplates([]));
      channelDefinitions.clear();
      unavailableChannelIds.clear();
      invalidateAnalysisChannels();
      inspector.setChannels([], 'No source channels');
      paneRuntimes.forEach((runtime, index) => {
        syncPaneAssignedChannels(runtime, activeWorkspace()?.panes[index]);
      });
      renderGraphLayout();
      syncActivePaneContext();
    }
  };

  const setLog = (
    summary: ImportedLogSummary,
    recordCount: number,
    channelData: NumericChannelDataSource,
    options: {
      readonly unavailableChannelIds?: readonly string[];
      readonly channelIdAliases?: ReadonlyMap<string, string>;
    } = {},
  ): LoggerUiPopulationPerformance => {
    const now = (): number => globalThis.performance?.now() ?? Date.now();
    const totalStarted = now();
    const workspaceStarted = now();
    availabilityDiagnostics.clear();
    integrityDiagnostics=undefined;
    integritySource = summary.source;
    analysisSourceTimeRange = summary.timeRange ? { ...summary.timeRange } : undefined;
    workspaceGeneration += 1;
    const fullViewport = summary.timeRange
      ? createFullViewport(summary.timeRange.startMs, summary.timeRange.endMs)
      : undefined;
    const cursorStart = summary.timeRange?.startMs ?? 0;
    workspaces = workspaces.map((workspace) => ({
      ...workspace,
      viewport: fullViewport ? { ...fullViewport } : undefined,
      cursorTimeMs: cursorStart,
      viewHistory: fullViewport ? [{ ...fullViewport }] : [],
      viewHistoryIndex: fullViewport ? 0 : -1,
      lastHistoryMutationMs: 0,
    }));
    if (!workspaces.some((workspace) => workspace.id === activeWorkspaceId)) {
      activeWorkspaceId = workspaces[0]?.id ?? '';
    }
    refreshWorkspaceSelector();
    graphSelector.setEnabled(loggerWorkspaceEditingAvailable(summary.channels.length));
    paneRuntimes.forEach((runtime) => runtime.activeChannelIds.clear());
    const workspaceMs = now() - workspaceStarted;

    const channelModelStarted = now();
    channelDefinitions = new Map(summary.channels.map((channel) => [channel.id, channel]));
    graphSelector.setTemplates(availableStarterWorkspaceTemplates(summary.channels));
    channelIdAliases = new Map(options.channelIdAliases ?? []);
    unavailableChannelIds.clear();
    for (const channelId of options.unavailableChannelIds ?? []) unavailableChannelIds.add(channelId);
    materializeInitialStarterWorkspace(summary.channels);
    invalidateAnalysisChannels();
    channelDataSource = channelData;
    logMarkers = summary.markers;
    const channelModelMs = now() - channelModelStarted;

    const inspectorStarted = now();
    inspector.setChannels(summary.channels, summary.source.displayName, options.unavailableChannelIds ?? []);
    const inspectorMs = now() - inspectorStarted;

    const timelineStarted = now();
    timeline.setTimeRange(summary.timeRange, recordCount);
    timeline.setOverviewContent([], logMarkers);
    const timelineMs = now() - timelineStarted;

    const graphSetupStarted = now();
    paneRuntimes.forEach((runtime, index) => {
      runtime.graph.setLog(summary.channels, channelData, summary.timeRange);
      syncPaneAssignedChannels(runtime, activeWorkspace()?.panes[index]);
    });
    const graphSetupMs = now() - graphSetupStarted;

    const layoutStarted = now();
    renderGraphLayout();
    const layoutMs = now() - layoutStarted;

    const valueSearchStarted = now();
    valueSearch.setLog(channelData);
    valueSearch.setActiveChannels([]);
    const valueSearchMs = now() - valueSearchStarted;

    const viewportStarted = now();
    if (summary.timeRange) {
      previousCursorTimeMs = summary.timeRange.startMs;
      syncViewport(createFullViewport(summary.timeRange.startMs, summary.timeRange.endMs));
    } else {
      previousCursorTimeMs = 0;
      syncViewport(undefined);
    }
    const viewportMs = now() - viewportStarted;

    const diagnosticsStarted = now();
    parserContext = parserEvidence?.sourceContext(summary.source) ?? { sourceIdentity: summary.source.id };
    publishDiagnostics(summary.diagnostics);
    const diagnosticsMs = now() - diagnosticsStarted;

    return {
      totalMs: now() - totalStarted,
      workspaceMs,
      channelModelMs,
      inspectorMs,
      timelineMs,
      graphSetupMs,
      layoutMs,
      valueSearchMs,
      viewportMs,
      diagnosticsMs,
    };
  };

  const refreshGrowingLog = async (
    summary: ImportedLogSummary,
    recordCount: number,
    options: { readonly followLatest?: boolean; readonly followWindowMs?: number } = {},
  ): Promise<void> => {
    if (!channelDataSource) return;
    analysisSourceTimeRange = summary.timeRange ? { ...summary.timeRange } : analysisSourceTimeRange;
    logMarkers = summary.markers;
    parserContext = parserEvidence?.sourceContext(summary.source) ?? { sourceIdentity: summary.source.id };
    publishDiagnostics(summary.diagnostics);
    timeline.extendTimeRange(summary.timeRange, recordCount, logMarkers);

    if (summary.timeRange) {
      const nextViewport = extendLiveViewport(viewport, summary.timeRange, {
        followLatest: options.followLatest ?? false,
        followWindowMs: options.followWindowMs ?? 10_000,
      });
      syncViewport(nextViewport);
    }

    await Promise.all(paneRuntimes.map((runtime) => runtime.graph.refreshGrowingSource(summary.timeRange)));
    if (options.followLatest && summary.timeRange) setCursorWithoutFollow(summary.timeRange.endMs);
    syncActivePaneContext();
    refreshSelectedChannelStatistics();
  };

  const setImportError = (message: string, context: ParserEvidenceContext = {}): void => {
    parserContext = context;
    workspaceGeneration += 1;
    workspaces = workspaces.map((workspace) => ({
      ...workspace,
      viewport: undefined,
      cursorTimeMs: 0,
      viewHistory: [],
      viewHistoryIndex: -1,
      lastHistoryMutationMs: 0,
    }));
    refreshWorkspaceSelector();
    graphSelector.setEnabled(loggerWorkspaceEditingAvailable(catalogChannelDefinitions.size));
    paneRuntimes.forEach((runtime) => runtime.activeChannelIds.clear());
    channelDefinitions.clear();
    channelIdAliases.clear();
    unavailableChannelIds.clear();
    channelDataSource = undefined;
    analysisSourceTimeRange = undefined;
    integritySource = undefined;
    logMarkers = [];
    if (catalogChannelDefinitions.size > 0) {
      channelDefinitions = new Map(catalogChannelDefinitions);
      materializeInitialStarterWorkspace([...catalogChannelDefinitions.values()]);
      inspector.setCatalogChannels([...catalogChannelDefinitions.values()], catalogSourceName || 'INI');
    } else {
      inspector.setError(message);
    }
    invalidateAnalysisChannels();
    timeline.setTimeRange(undefined, 0);
    syncViewport(undefined);
    paneRuntimes.forEach((runtime) => runtime.graph.clear());
    renderGraphLayout();
    valueSearch.clear();
    publishDiagnostics([{
      code: 'import-failed',
      severity: 'error',
      message,
      recoverable: false,
    }]);
  };

  const getWorkspaceState = (): LoggerWorkspaceState => ({
    activeWorkspaceId,
    workspaces: workspaces.map((workspace): GraphWorkspaceSnapshot => {
      const activePane = workspace.panes.find((pane) => pane.id === workspace.activePaneId) ?? workspace.panes[0];
      return {
        id: workspace.id,
        name: workspace.name,
        channelIds: [...(activePane?.channelIds ?? [])],
        layout: workspace.layout,
        activePaneId: workspace.activePaneId,
        panes: workspace.panes.map((pane): GraphPaneSnapshot => ({ id: pane.id, channelIds: [...pane.channelIds] })),
        paneGeometry: structuredClone(workspace.paneGeometry),
        minimizedPaneIds: [...workspace.minimizedPaneIds],
        maximizedPaneId: workspace.maximizedPaneId,
        freeformArrange: workspace.freeformArrange,
        viewport: workspace.viewport ? { ...workspace.viewport } : undefined,
        cursorTimeMs: workspace.cursorTimeMs,
        viewHistory: workspace.viewHistory.map((item) => ({ ...item })),
        viewHistoryIndex: workspace.viewHistoryIndex,
      };
    }),
    timeline: timeline.getWorkspaceState(),
    inspector: inspector.getWorkspaceState(),
  });

  const restoreWorkspaceState = async (state: LoggerWorkspaceState): Promise<void> => {
    restoringWorkspaceState = true;
    workspaceGeneration += 1;
    try {
      const hadPersistedWorkspaces = state.workspaces.length > 0;
      workspaces = state.workspaces.map((workspace) => {
        const layout = workspace.layout ?? 'single';
        const panes = normalizePaneStates(workspace.panes, workspace.channelIds).map((pane) => ({
          ...pane,
          channelIds: normalizePersistentChannelIds(pane.channelIds),
        }));
        const visibleIds = panes.slice(0, paneCountForLayout(layout)).map((pane) => pane.id);
        const activePaneId = workspace.activePaneId && visibleIds.includes(workspace.activePaneId)
          ? workspace.activePaneId
          : panes[0]!.id;
        return {
          id: workspace.id,
          name: workspace.id === SINGLE_RESOLVER_RUNTIME_ID && workspace.name === 'General · Single'
            ? 'General'
            : workspace.name,
          layout,
          activePaneId,
          panes,
          paneGeometry: workspace.paneGeometry ? structuredClone(workspace.paneGeometry) : freeformArrangement(workspace.freeformArrange ?? 'mosaic'),
          minimizedPaneIds: [...(workspace.minimizedPaneIds ?? [])]
            .filter((id) => GRAPH_PANE_IDS.includes(id as typeof GRAPH_PANE_IDS[number])),
          maximizedPaneId: workspace.maximizedPaneId,
          freeformArrange: workspace.freeformArrange ?? 'mosaic',
          viewport: workspace.viewport ? { ...workspace.viewport } : undefined,
          cursorTimeMs: workspace.cursorTimeMs,
          viewHistory: workspace.viewHistory.map((item) => ({ ...item })),
          viewHistoryIndex: Math.min(Math.max(-1, workspace.viewHistoryIndex), workspace.viewHistory.length - 1),
          lastHistoryMutationMs: 0,
        };
      });
      if (workspaces.length === 0) {
        workspaces = [createInitialWorkspace(
          SINGLE_RESOLVER_RUNTIME_ID,
          SINGLE_RESOLVER_TEST_WORKSPACE.name,
          SINGLE_RESOLVER_TEST_WORKSPACE.layout,
        )];
      }
      starterWorkspaceMaterialized = hadPersistedWorkspaces;
      if (!hadPersistedWorkspaces) {
        materializeInitialStarterWorkspace([...channelDefinitions.values()], false);
      }

      workspaceCounter = Math.max(
        1,
        ...workspaces.map((workspace) => {
          const match = workspace.id.match(/^graph-(\d+)$/);
          return match ? Number(match[1]) : 1;
        }),
      );

      inspector.restoreWorkspaceState(state.inspector);
      workspaceRow.classList.toggle('workspace-row--inspector-hidden', !state.inspector.visible);
      sensorToggle.textContent = state.inspector.visible ? 'Hide sensors' : 'Show sensors';
      sensorToggle.title = state.inspector.visible ? 'Hide Full Sensor List' : 'Show Full Sensor List';
      sensorToggle.setAttribute('aria-expanded', String(state.inspector.visible));

      timeline.restoreWorkspaceState(state.timeline);
      timelineWrap.classList.toggle('timeline-wrap--compact', !state.timeline.expanded);
      timelineToggle.textContent = state.timeline.expanded ? 'Hide controls' : 'Show controls';
      timelineToggle.title = state.timeline.expanded ? 'Collapse Timeline controls' : 'Expand Timeline controls';
      timelineToggle.setAttribute('aria-expanded', String(state.timeline.expanded));

      const targetId = workspaces.some((workspace) => workspace.id === state.activeWorkspaceId)
        ? state.activeWorkspaceId
        : workspaces[0]!.id;
      activeWorkspaceId = '';
      refreshWorkspaceSelector();
      await restoreWorkspace(targetId);
      reconcileAssignedVisiblePaneChannels();
      refreshWorkspaceSelector();
      refreshViewHistoryState();
    } finally {
      restoringWorkspaceState = false;
    }
  };

  const getAnalysisContext = (): LoggerAnalysisContext => {
    // Contexts can outlive Logger navigation/replacement. Bind their loader to
    // the same source, available definitions and extent advertised below; never
    // resolve metadata from mutable Logger state after an asynchronous read.
    const source = channelDataSource;
    const sampleExtent = source?.sampleCount ?? 0;
    const sourceRevision = analysisDataRevision;
    const descriptor = integritySource ? { ...integritySource } : undefined;
    const sourceTimeRange = analysisSourceTimeRange ? { startMs: analysisSourceTimeRange.startMs, endMs: analysisSourceTimeRange.endMs } : undefined;
    const channels = analysisChannels();
    const definitions = new Map(channels.map((channel) => [channel.id, channel]));
    const runtime = activePaneRuntime();
    const traces = runtime
      ? runtime.graph.getOverviewTraces().flatMap((trace) => {
          const channel = definitions.get(trace.channelId);
          if (!channel) return [];
          return [{
            channel,
            range: trace.range,
            complete: source !== undefined
              && trace.range.startSampleIndex === 0
              && trace.range.values.length >= sampleExtent,
            color: trace.color,
          }];
        })
      : [];

    ownerEvidence.event('logger.context.created', { channels: channels.length, traces: traces.length, sampleExtent }, { sourceRevision });
    const activeColors = new Map(traces.map((trace) => [trace.channel.id, trace.color]));
    const palette = ['#58aef6', '#ffb15a', '#7ddf8a', '#df7dcb', '#ffd45a', '#67d8d2', '#ff7f7f', '#9ca7ff'];
    const colorFor = (channelId: string): string => {
      const active = activeColors.get(channelId);
      if (active) return active;
      let hash = 0;
      for (let index = 0; index < channelId.length; index += 1) hash = ((hash * 31) + channelId.charCodeAt(index)) | 0;
      return palette[Math.abs(hash) % palette.length]!;
    };

    const loadTraces = async (
      channelIds: readonly string[],
      startMs?: number,
      endMs?: number,
    ): Promise<readonly LoggerAnalysisTraceContext[]> => {
      if (!source) return [];
      const requestedIds = [...new Set(channelIds)]
        .filter((channelId) => definitions.has(channelId));
      if (requestedIds.length === 0) return [];

      let startSampleIndex = 0;
      let sampleCount = sampleExtent;
      if (
        startMs !== undefined
        && endMs !== undefined
        && Number.isFinite(startMs)
        && Number.isFinite(endMs)
        && source.sampleRangeForTime
      ) {
        const scoped = source.sampleRangeForTime(Math.min(startMs, endMs), Math.max(startMs, endMs));
        startSampleIndex = Math.max(0, Math.min(sampleExtent, scoped.startSampleIndex));
        sampleCount = Math.max(0, Math.min(sampleExtent - startSampleIndex, scoped.sampleCount));
      }
      if (sampleCount <= 0) return [];

      const operation = ownerEvidence.begin('logger.analysis-traces', { sourceRevision, requested: requestedIds.length, startSampleIndex, sampleCount, currentSource: source === channelDataSource });
      try {
        const ranges = new Map<string, NumericChannelRange>();
        if (source.readChannelsRange && requestedIds.length > 1) {
          const batch = await source.readChannelsRange(requestedIds, startSampleIndex, sampleCount);
          for (const [channelId, range] of batch.ranges) ranges.set(channelId, range);
        } else {
          const resolved = await Promise.all(requestedIds.map(async (channelId) => [
            channelId,
            await source.readChannelRange(channelId, startSampleIndex, sampleCount),
          ] as const));
          for (const [channelId, range] of resolved) ranges.set(channelId, range);
        }

        return requestedIds.flatMap((channelId) => {
          const channel = definitions.get(channelId);
          const range = ranges.get(channelId);
          if (!channel || !range) return [];
          return [{
            channel,
            range,
            complete: range.startSampleIndex <= startSampleIndex && range.values.length >= sampleCount,
            color: colorFor(channelId),
          }];
        });
      } catch (error) {
        operation?.finish('failure', 'channel-read-failed');
        throw error;
      } finally {
        if (operation?.outcome === undefined) operation?.finish('success');
      }
    };

    return {
      traces,
      channels,
      loadTraces,
      ...(source ? { source: { identity: source, sampleCount: sampleExtent, revision: sourceRevision, ...(descriptor ? { descriptor } : {}) }, sourceIntegrity: integrityMarkers } : {}),
      ...(sourceTimeRange ? { sourceTimeRange } : {}),
      setAnalysisRange: ({ startMs, endMs }) => {
        if (!source || source !== channelDataSource || sourceRevision !== analysisDataRevision || source.sampleCount !== sampleExtent || !sourceTimeRange
          || sourceTimeRange.startMs !== analysisSourceTimeRange?.startMs || sourceTimeRange.endMs !== analysisSourceTimeRange?.endMs
          || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
        const start = Math.max(sourceTimeRange.startMs, Math.min(startMs, endMs));
        const end = Math.min(sourceTimeRange.endMs, Math.max(startMs, endMs));
        if (!(end > start)) return false;
        timeline.setAnalysisRange(start, end);
        return analysisStartMs === start && analysisEndMs === end;
      },
      aTimeMs: analysisStartMs,
      bTimeMs: analysisEndMs,
      savedRanges: timeline.getWorkspaceState().savedRanges.map((range) => ({ ...range })),
    };
  };

  const focusAnalysisRange = (startMs: number, endMs: number): void => {
    const sourceRange = analysisSourceTimeRange;
    if (!sourceRange || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return;
    let low = Math.max(sourceRange.startMs, Math.min(startMs, endMs));
    let high = Math.min(sourceRange.endMs, Math.max(startMs, endMs));
    if (high < low) return;
    if (high === low) {
      const padding = Math.max(1, (sourceRange.endMs - sourceRange.startMs) * 0.005);
      low = Math.max(sourceRange.startMs, low - padding);
      high = Math.min(sourceRange.endMs, high + padding);
    }
    if (!(high > low)) return;
    const target = createFullViewport(low, high);
    syncViewport(target, 'record');
    centerCursorInViewport(target);
  };

  const getRuntimeDiagnosticSnapshot = (): LoggerRuntimeDiagnosticSnapshot => {
    const workspace = activeWorkspace();
    const visiblePaneCount = workspace ? paneCountForLayout(workspace.layout) : 0;
    const visiblePaneIds = new Set(workspace?.panes.slice(0, visiblePaneCount).map((pane) => pane.id) ?? []);
    const panes = paneRuntimes.map((runtime) => {
      const pane = workspace?.panes.find((candidate) => candidate.id === runtime.id);
      const assignedChannelIds = [...(pane?.channelIds ?? [])];
      const renderableAssignedChannelIds = renderablePersistentChannelIds(assignedChannelIds)
        .filter((channelId) => channelDefinitions.has(channelId) && !unavailableChannelIds.has(channelId));
      const renderableSet = new Set(renderableAssignedChannelIds);
      return {
        id: runtime.id,
        visible: visiblePaneIds.has(runtime.id),
        assignedChannelIds,
        renderableAssignedChannelIds,
        unavailableAssignedChannelIds: assignedChannelIds.filter((channelId) => !renderableSet.has(channelId)),
        activeChannelIds: [...runtime.activeChannelIds],
        activeTraceRangeBytes: runtime.graph.getRetainedRangeMemory().bytes,
      };
    });

    return {
      hasChannelDataSource: channelDataSource !== undefined,
      channelDefinitionCount: channelDefinitions.size,
      catalogChannelCount: catalogChannelDefinitions.size,
      unavailableChannelCount: unavailableChannelIds.size,
      aliasCount: channelIdAliases.size,
      activeWorkspaceId,
      workspaceCount: workspaces.length,
      restoringWorkspaceState,
      visiblePaneCount,
      assignedChannelCount: panes.filter((pane) => pane.visible).reduce((sum, pane) => sum + pane.assignedChannelIds.length, 0),
      renderableAssignedChannelCount: panes.filter((pane) => pane.visible)
        .reduce((sum, pane) => sum + pane.renderableAssignedChannelIds.length, 0),
      unavailableAssignedChannelCount: panes.filter((pane) => pane.visible)
        .reduce((sum, pane) => sum + pane.unavailableAssignedChannelIds.length, 0),
      activeTraceCount: panes.filter((pane) => pane.visible).reduce((sum, pane) => sum + pane.activeChannelIds.length, 0),
      activeTraceRangeBytes: panes.filter((pane) => pane.visible).reduce((sum, pane) => sum + pane.activeTraceRangeBytes, 0),
      panes,
    };
  };

  refreshWorkspaceSelector();
  graphSelector.setEnabled(false);
  renderGraphLayout();
  refreshViewHistoryState();

  return {
    element: page,
    graphSelector: graphSelector.element,
    headerTools,
    keyboardShortcutsControl: shortcutWrap,
    diagnosticsControl: diagnostics.element,
    setLog,
    setChannelCatalog,
    clearChannelCatalog,
    setImportError,
    setDiagnostics: publishDiagnostics,
    dismissSourceIntegrityNotice: target => {
      for (const runtime of paneRuntimes) runtime.graph.dismissSourceIntegrityNotice(target);
    },
    disposeSourceIntegrity: () => {
      availabilityDiagnostics.clear();
      combinedIntegrityDiagnostics=[];
      integrityDisposed = true;
      integritySource = undefined;
      integrityDiagnostics = undefined;
      integrityMarkers = [];
      timeline.setSourceIntegrity(integrityMarkers);
      for (const runtime of paneRuntimes) runtime.graph.disposeSourceIntegrity();
    },
    getParserDiagnosticsReport: () => diagnostics.reportText(),
    getParserDiagnosticsEvidence: () => diagnostics.getDiagnostics(),
    refreshValidity: () => {
      analysisDataRevision += 1;
      paneRuntimes.forEach((runtime) => runtime.graph.refreshValidity());
      timeline.refreshValidity();
      timeline.refreshOverview();
    },
    refreshGrowingLog,
    setPlaybackSpeed: (speed) => { timeline.setPlaybackSpeed(speed); },
    getDiagnosticMarkerPlacement: () => integrityPlacement,
    setDiagnosticMarkerPlacement,
    setHighZoomSamplePointsVisible: (visible) => {
      paneRuntimes.forEach((runtime) => runtime.graph.setHighZoomSamplePointsVisible(visible));
    },
    setTimelineOverviewTracesVisible: (visible) => { timeline.setOverviewTracesVisible(visible); },
    onChannelPerformance: (listener) => { channelPerformanceListener = listener; },
    onWorkspaceRestorePerformance: (listener) => { workspaceRestorePerformanceListener = listener; },
    onWorkspaceMutation: (listener) => { workspaceMutationListener = listener; },
    onAnalyzeRange: (listener) => { timeline.onAnalyzeRequest(() => listener()); },
    getWorkspaceState,
    getRuntimeDiagnosticSnapshot,
    cancelNavigationGesture:()=>paneRuntimes.forEach(pane=>pane.graph.cancelNavigationGesture()),
    clearHoverInspection:()=>paneRuntimes.forEach(pane=>pane.graph.setHoverTime(undefined)),
    getAnalysisContext,
    getAnalysisSourceState: () => ({ identity: channelDataSource, revision: analysisDataRevision, sampleCount: channelDataSource?.sampleCount ?? 0, aTimeMs: analysisStartMs, bTimeMs: analysisEndMs }),
    focusAnalysisTimes,
    focusAnalysisRange,
    refreshAnalysisRangeStatistics: () => { if (!page.hidden && analysisRangeStatisticsDirty) refreshSelectedChannelStatistics(); },
    restoreWorkspaceState,
    restoreActiveWorkspace: async () => {
      const workspaceId = activeWorkspaceId;
      if (workspaceId) await restoreWorkspace(workspaceId, true);
    },
    reconcileAssignedChannels: reconcileAssignedVisiblePaneChannels,
  };
}
