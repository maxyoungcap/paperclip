import { OrgChartControls, type OrgChartActions } from "@/components/OrgChartControls";
import { StarToggle } from "@/components/StarToggle";
import { useResourceMemberships, useResourceMembershipMutation } from "@/hooks/useResourceMemberships";
import { AgentAvatar } from "@/components/AgentAvatar";
import { createPortal } from "react-dom";
import { useOrgLive } from "./org-chart/use-org-live";
import { useExternalObservers, externalNodeKey, externalEvidence } from "./org-chart/use-external-observers";
import { ExternalObserverCard, ExternalObserverDetails } from "./org-chart/ExternalObserverCard";
import { OrgAgentDetails, TaskLink } from "./org-chart/OrgAgentDetails";
import { availabilityLabel, orgStatusLabels, operationLabels, configuredModelLabel } from "./org-chart/live-format";
import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "../lib/utils";
import { useEffect, useRef, useState, useMemo, useCallback, useId, useImperativeHandle, type Ref } from "react";
import { Link, useLocation } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import { heartbeatsApi } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import { layoutOrganization, routeReportingEdges, type LayoutNode } from "./org-chart/layout";
import { collectChartTasks } from "./org-chart/tasks";
import { createTaskPreview } from "./org-chart/task-preview";
import { agentsApi, type OrgNode } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Download, Network, Upload, Layers, Paperclip } from "lucide-react";
import { AGENT_ROLE_LABELS, type Agent } from "@paperclipai/shared";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 2;
const FIT_PADDING = 40;
const TOUCH_MOVE_THRESHOLD = 6;

interface Point {
  x: number;
  y: number;
}

interface TouchGesture {
  mode: "pan" | "pinch" | null;
  startPoint: Point;
  startPan: Point;
  startZoom: number;
  startDistance: number;
  startCenter: Point;
  moved: boolean;
}

// ── Layout algorithm ────────────────────────────────────────────────────

/** Flatten layout tree to list of nodes. */
function flattenLayout(nodes: LayoutNode[]): LayoutNode[] {
  const result: LayoutNode[] = [];
  function walk(n: LayoutNode) {
    result.push(n);
    n.children.forEach(walk);
  }
  nodes.forEach(walk);
  return result;
}

function clampZoom(value: number): number {
  return Math.min(Math.max(value, MIN_ZOOM), MAX_ZOOM);
}

function fitChartToViewport(
  containerWidth: number,
  containerHeight: number,
  bounds: { width: number; height: number; maxFitZoom: number },
  topInset: number,
): { zoom: number; pan: Point } | null {
  if (containerWidth <= FIT_PADDING || containerHeight - topInset <= FIT_PADDING || bounds.width <= 0 || bounds.height <= 0) return null;

  const scaleX = (containerWidth - FIT_PADDING) / bounds.width;
  const scaleY = (containerHeight - topInset - FIT_PADDING) / bounds.height;
  const zoom = clampZoom(Math.min(scaleX, scaleY, bounds.maxFitZoom));
  const chartWidth = bounds.width * zoom;
  const chartHeight = bounds.height * zoom;

  return {
    zoom,
    pan: {
      x: (containerWidth - chartWidth) / 2,
      y: topInset + (containerHeight - topInset - chartHeight) / 2,
    },
  };
}

function touchPoint(touch: React.Touch): Point {
  return { x: touch.clientX, y: touch.clientY };
}

function touchDistance(a: React.Touch, b: React.Touch): number {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}

function touchCenter(a: React.Touch, b: React.Touch, container: HTMLDivElement): Point {
  const rect = container.getBoundingClientRect();
  return {
    x: (a.clientX + b.clientX) / 2 - rect.left,
    y: (a.clientY + b.clientY) / 2 - rect.top,
  };
}

import { agentDisplayAdapterType } from "../adapters/adapter-display-registry";

// ── Main component ──────────────────────────────────────────────────────

export interface OrgChartProps {
  /** Pre-filtered tree for embedding the chart in another collection page. */
  orgTree?: OrgNode[];
  /** Agent records paired with a pre-filtered embedded tree. */
  agents?: Agent[];
  /** Nonmatching agents remain in place and navigable, with reduced opacity. */
  matchingAgentIds?: ReadonlySet<string>;
  /** Hides page-level actions and breadcrumb ownership. */
  embedded?: boolean;
  /** Toolbar slot beside New Agent when embedded in the roster. */
  controlsContainer?: HTMLElement | null;
  /** Let an external toolbar own camera controls through view transitions. */
  actionsRef?: Ref<OrgChartActions>;
  /** Task layering is hidden on product surfaces while its design is being explored. */
  enableTaskLayer?: boolean;
}

export function OrgChart({ orgTree: providedOrgTree, agents: providedAgents, matchingAgentIds, embedded = false, controlsContainer, actionsRef, enableTaskLayer = false }: OrgChartProps = {}) {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const location = useLocation();
  const [days, setDays] = useState(7);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedExternalId, setSelectedExternalId] = useState<string | null>(null);
  const externalTrigger = useRef<HTMLElement | null>(null);
  const external = useExternalObservers(selectedCompanyId);
  const externalById = useMemo(() => new Map(external.items.map(item => [externalNodeKey(item.agent.sourceId, item.agent.externalAgentId), item])), [external.items]);
  const liveQuery = useOrgLive(selectedCompanyId, days);
  const liveView = useQueryView(liveQuery);
  const liveEvidenceReady = liveView.kind === "ready";
  const liveById = useMemo(() => new Map(liveQuery.data?.agents.map(agent => [agent.agentId, agent]) ?? []), [liveQuery.data]);
  useEffect(() => { setSelectedAgentId(null); }, [selectedCompanyId]);
  useEffect(() => { setSelectedExternalId(null); }, [selectedCompanyId]);
  useEffect(() => { if (!external.eligible || external.forbidden) setSelectedExternalId(null); }, [external.eligible, external.forbidden]);
  const simulateTasks = import.meta.env.DEV && new URLSearchParams(location.search).get("orgTasks") === "demo";
  // Import is floored server-side on cloud-managed instances (403 cloud_managed), so the
  // button is hidden rather than dead-ending. Export stays available. Both
  // buttons also respect the operator-hidden settings registry.
  const isCloud = Boolean(useCloudInstance());
  const { hidden: hiddenSettings } = useHiddenSettings();
  const showImport = !isCloud && !hiddenSettings.has("company.import");
  const showExport = !hiddenSettings.has("company.export");

  const orgTreeQuery = useQuery({
    queryKey: queryKeys.org(selectedCompanyId!),
    queryFn: () => agentsApi.org(selectedCompanyId!),
    enabled: !!selectedCompanyId && providedOrgTree === undefined,
  });
  const { data: queriedOrgTree, isLoading } = orgTreeQuery;
  const orgTreeView = useQueryView(orgTreeQuery);

  const { data: queriedAgents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && providedAgents === undefined,
  });
  const orgTree = providedOrgTree ?? queriedOrgTree;
  const agents = providedAgents ?? queriedAgents;
  const chartTree = useMemo(() => [...(orgTree ?? []), ...external.hierarchy], [orgTree, external.hierarchy]);

  const memberships = useResourceMemberships(selectedCompanyId);
  const membershipMutation = useResourceMembershipMutation(selectedCompanyId);
  const starredAgents = useMemo(() => new Set(memberships.data?.starredAgentIds ?? []), [memberships.data?.starredAgentIds]);

  const agentMap = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of agents ?? []) m.set(a.id, a);
    return m;
  }, [agents]);

  useEffect(() => {
    if (!embedded) setBreadcrumbs([{ label: "Org Chart" }]);
  }, [embedded, setBreadcrumbs]);

  const [tasksVisible, setShowTasks] = useState(simulateTasks);
  const showTasks = enableTaskLayer && tasksVisible;
  const taskRunsQuery = useQuery({
    queryKey: [...queryKeys.liveRuns(selectedCompanyId!), "org-chart-tasks"],
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!, { limit: 100 }),
    enabled: Boolean(selectedCompanyId && showTasks && !simulateTasks), refetchInterval: showTasks && !simulateTasks ? 15000 : false,
  });
  const taskIds = useMemo(() => [...new Set((taskRunsQuery.data ?? []).filter(run => run.status === "running" && run.issueId).map(run => run.issueId!))].sort(), [taskRunsQuery.data]);
  const taskTitlesQuery = useQuery({
    queryKey: ["org-chart-task-titles", selectedCompanyId, taskIds],
    queryFn: async () => {
      const titles = [];
      for (let start = 0; start < taskIds.length; start += ISSUE_SUMMARIES_MAX_IDS) {
        titles.push(...await issuesApi.summaries(selectedCompanyId!, taskIds.slice(start, start + ISSUE_SUMMARIES_MAX_IDS)));
      }
      return titles;
    },
    enabled: Boolean(selectedCompanyId && showTasks && taskIds.length && !simulateTasks),
  });
  const taskRunsView = useQueryView(taskRunsQuery);
  const taskTitlesView = useQueryView(taskTitlesQuery);
  const tasks = useMemo(() => {
    if (!showTasks) return [];
    if (simulateTasks) return createTaskPreview(orgTree ?? []);
    return collectChartTasks(taskRunsQuery.data ?? [], taskTitlesQuery.data ?? [], new Set(agentMap.keys()));
  }, [showTasks, simulateTasks, orgTree, taskRunsQuery.data, taskTitlesQuery.data, agentMap]);
  const [geometry] = useState(() => {
    const css = getComputedStyle(document.documentElement);
    const value = (name: string) => parseFloat(css.getPropertyValue(`--org-${name}`)) || 0;
    const liveHeight = value("live-card-height");
    return { leaderWidth: value("leader-width"), leaderHeight: liveHeight || value("leader-height"), managerWidth: value("manager-width"), managerHeight: liveHeight || value("manager-height"), memberWidth: value("member-width"), memberHeight: liveHeight || value("member-height"), gap: value("gap"), levelGap: value("level-gap"), padding: value("padding"), sparsePadding: value("sparse-padding"), fitZoomMax: value("fit-zoom-max"), sparseFitZoomMax: value("sparse-fit-zoom-max"), taskHeight: value("task-height"), taskBandHeight: value("task-band-height"), taskLabelWidth: value("task-label-width"), taskLegendHeight: value("task-legend-height"), toolbarClearance: value("toolbar-clearance"), liveSummaryHeight: value("live-summary-height"), initialZoomMin: value("live-initial-zoom-min") };
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const taskMaskId = useId();
  const [taskScroll, setTaskScroll] = useState(0);
  const taskTouchX = useRef<number | null>(null);
  const [toolbarHeight, setToolbarHeight] = useState(embedded ? geometry.toolbarClearance : 0);
  useEffect(() => {
    const toolbar = controlsContainer?.closest(".agents-org-toolbar") as HTMLElement | null;
    if (!toolbar) return;
    const measure = () => setToolbarHeight(toolbar.offsetHeight);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(toolbar);
    return () => observer?.disconnect();
  }, [controlsContainer]);
  // When enabled, reserve a stable band so toggling the overlay never refits the tree.
  const summaryRef = useRef<HTMLDivElement>(null);
  const [summaryHeight, setSummaryHeight] = useState(geometry.liveSummaryHeight);
  useEffect(() => {
    const summary = summaryRef.current;
    if (!summary) return;
    const measure = () => setSummaryHeight(summary.offsetHeight);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(summary);
    return () => observer?.disconnect();
  }, [orgTree]);
  const topInset = toolbarHeight + summaryHeight + (enableTaskLayer ? geometry.taskBandHeight : 0);
  const [viewport, setViewport] = useState({ width: 800, height: 600 });
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => setViewport(previous => {
      const width = container.clientWidth, height = container.clientHeight;
      return width === previous.width && height === previous.height ? previous : { width, height };
    });
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(container); window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [orgTree]);
  const arrangement = useMemo(() => layoutOrganization(chartTree, { width: viewport.width, height: Math.max(0, viewport.height - topInset) }, geometry), [chartTree, viewport, geometry, topInset]);
  const layout = arrangement.roots;
  const allNodes = useMemo(() => flattenLayout(layout), [layout]);
  const nodesById = useMemo(() => new Map(allNodes.map(node => [node.id, node])), [allNodes]);
  const edges = useMemo(() => routeReportingEdges(layout, geometry.gap), [layout, geometry.gap]);
  const bounds = useMemo(() => ({ width: arrangement.width, height: arrangement.height, maxFitZoom: arrangement.maxFitZoom }), [arrangement]);

  // Pan & zoom state
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const touchGesture = useRef<TouchGesture>({
    mode: null,
    startPoint: { x: 0, y: 0 },
    startPan: { x: 0, y: 0 },
    startZoom: 1,
    startDistance: 0,
    startCenter: { x: 0, y: 0 },
    moved: false,
  });
  const suppressNextCardClick = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
    };
  }, []);

  const hierarchyKey = allNodes.map(node => `${node.id}:${node.x}:${node.y}:${node.width}:${node.height}`).join("|");

  // Refitting depends on structure and viewport, never live status or task updates.
  const hasInitialized = useRef(false);
  useEffect(() => {
    hasInitialized.current = false;
  }, [hierarchyKey, selectedCompanyId, topInset]);

  useEffect(() => {
    if (hasInitialized.current || allNodes.length === 0 || !containerRef.current) return;
    const container = containerRef.current;
    const fitted = fitChartToViewport(container.clientWidth, container.clientHeight, bounds, topInset);
    if (!fitted) return;

    hasInitialized.current = true;
    const initialZoom = Math.max(fitted.zoom, geometry.initialZoomMin);
    setZoom(initialZoom);
    setPan(initialZoom === fitted.zoom ? fitted.pan : { x: (container.clientWidth - bounds.width * initialZoom) / 2, y: topInset + geometry.padding * initialZoom });
  }, [allNodes, bounds, topInset]);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // Don't drag if clicking a card
    const target = e.target as HTMLElement;
    if (target.closest("[data-org-card], button, a")) return;
    setDragging(true);
    dragStart.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
  }, [pan]);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (!dragging) return;
    const dx = e.clientX - dragStart.current.x;
    const dy = e.clientY - dragStart.current.y;
    setPan({ x: dragStart.current.panX + dx, y: dragStart.current.panY + dy });
  }, [dragging]);

  const handleMouseUp = useCallback(() => {
    setDragging(false);
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const newZoom = clampZoom(zoom * factor);

    // Zoom toward mouse position
    const scale = newZoom / zoom;
    setPan({
      x: mouseX - scale * (mouseX - pan.x),
      y: mouseY - scale * (mouseY - pan.y),
    });
    setZoom(newZoom);
  }, [zoom, pan]);

  const zoomTowardPoint = useCallback((newZoom: number, point: Point) => {
    const clampedZoom = clampZoom(newZoom);
    const scale = clampedZoom / zoom;
    setPan({
      x: point.x - scale * (point.x - pan.x),
      y: point.y - scale * (point.y - pan.y),
    });
    setZoom(clampedZoom);
  }, [zoom, pan]);

  const fitToScreen = useCallback(() => {
    if (!containerRef.current) return;
    const fitted = fitChartToViewport(
      containerRef.current.clientWidth,
      containerRef.current.clientHeight,
      bounds,
      topInset,
    );
    if (!fitted) return;

    setZoom(fitted.zoom);
    setPan(fitted.pan);
  }, [bounds, topInset]);

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length >= 2 && containerRef.current) {
      const [first, second] = [e.touches[0]!, e.touches[1]!];
      touchGesture.current = {
        mode: "pinch",
        startPoint: { x: 0, y: 0 },
        startPan: pan,
        startZoom: zoom,
        startDistance: touchDistance(first, second),
        startCenter: touchCenter(first, second, containerRef.current),
        moved: false,
      };
      return;
    }

    const touch = e.touches[0];
    if (!touch) return;
    touchGesture.current = {
      mode: "pan",
      startPoint: touchPoint(touch),
      startPan: pan,
      startZoom: zoom,
      startDistance: 0,
      startCenter: { x: 0, y: 0 },
      moved: false,
    };
  }, [pan, zoom]);

  const handleTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container || !touchGesture.current.mode) return;

    if (e.touches.length >= 2) {
      const [first, second] = [e.touches[0]!, e.touches[1]!];
      const distance = touchDistance(first, second);
      const center = touchCenter(first, second, container);

      if (touchGesture.current.mode !== "pinch" || touchGesture.current.startDistance === 0) {
        touchGesture.current = {
          mode: "pinch",
          startPoint: { x: 0, y: 0 },
          startPan: pan,
          startZoom: zoom,
          startDistance: distance,
          startCenter: center,
          moved: false,
        };
        return;
      }

      const gesture = touchGesture.current;
      const nextZoom = clampZoom(gesture.startZoom * (distance / gesture.startDistance));
      const scale = nextZoom / gesture.startZoom;
      const dx = center.x - gesture.startCenter.x;
      const dy = center.y - gesture.startCenter.y;
      gesture.moved =
        gesture.moved ||
        Math.abs(distance - gesture.startDistance) > TOUCH_MOVE_THRESHOLD ||
        Math.hypot(dx, dy) > TOUCH_MOVE_THRESHOLD;
      setZoom(nextZoom);
      setPan({
        x: center.x - scale * (gesture.startCenter.x - gesture.startPan.x),
        y: center.y - scale * (gesture.startCenter.y - gesture.startPan.y),
      });
      return;
    }

    const touch = e.touches[0];
    if (!touch || touchGesture.current.mode !== "pan") return;
    const dx = touch.clientX - touchGesture.current.startPoint.x;
    const dy = touch.clientY - touchGesture.current.startPoint.y;
    touchGesture.current.moved = touchGesture.current.moved || Math.hypot(dx, dy) > TOUCH_MOVE_THRESHOLD;
    setPan({
      x: touchGesture.current.startPan.x + dx,
      y: touchGesture.current.startPan.y + dy,
    });
  }, [pan, zoom]);

  const handleTouchEnd = useCallback(() => {
    if (touchGesture.current.moved) {
      suppressNextCardClick.current = true;
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressNextCardClick.current = false;
        suppressClickTimerRef.current = null;
      }, 400);
    }
    touchGesture.current = {
      mode: null,
      startPoint: { x: 0, y: 0 },
      startPan: pan,
      startZoom: zoom,
      startDistance: 0,
      startCenter: { x: 0, y: 0 },
      moved: false,
    };
  }, [pan, zoom]);

  const cameraActions = useMemo<OrgChartActions>(() => ({
    zoomIn: () => zoomTowardPoint(zoom * 1.2, { x: viewport.width / 2, y: viewport.height / 2 }),
    zoomOut: () => zoomTowardPoint(zoom * 0.8, { x: viewport.width / 2, y: viewport.height / 2 }),
    fit: fitToScreen,
  }), [zoomTowardPoint, zoom, viewport, fitToScreen]);
  useImperativeHandle(actionsRef, () => cameraActions, [cameraActions]);
  const controls = (
    <OrgChartControls {...cameraActions}>
      {enableTaskLayer && <Button variant={showTasks ? "secondary" : "outline"} size="sm" aria-pressed={showTasks} onClick={() => setShowTasks(value => !value)}><Layers className="size-4" />Tasks</Button>}
    </OrgChartControls>
  );
  const taskWidth = Math.min(geometry.taskLabelWidth, Math.max(0, viewport.width - geometry.padding * 2));
  const taskGap = geometry.gap / 2;
  const taskContentWidth = tasks.length * (taskWidth + taskGap) - taskGap;
  const taskStartX = Math.max(geometry.padding, (viewport.width - taskContentWidth) / 2);
  const taskLabelY = toolbarHeight + geometry.taskLegendHeight;
  const taskLinks = useMemo(() => {
    const links: Array<{ key: string; node: LayoutNode; x: number }> = [];
    tasks.forEach((task, index) => {
      const x = taskStartX + index * (taskWidth + taskGap) - taskScroll;
      if (x + taskWidth < 0 || x > viewport.width) return;
      task.agentIds.forEach((id, agentIndex) => {
        const node = nodesById.get(id);
        if (node) links.push({ key: `${task.id}-${id}`, node, x: x + taskWidth * (agentIndex + 1) / (task.agentIds.length + 1) });
      });
    });
    return links;
  }, [tasks, taskStartX, taskWidth, taskGap, taskScroll, viewport.width, nodesById]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Network} message="Select an organization to view the org chart." />;
  }

  // Keep a loaded chart on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (providedOrgTree === undefined && (isLoading || orgTreeView.kind === "reconnecting")) {
    return <PageSkeleton variant="org-chart" />;
  }

  if (providedOrgTree === undefined && orgTreeView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={orgTreeView.error}
        action="load the org chart"
        onRetry={orgTreeView.retry}
        retrying={orgTreeView.isFetching}
      />
    );
  }

  if (orgTree && orgTree.length === 0 && !external.eligible && !external.forbidden) {
    return <EmptyState icon={Network} message="No organizational hierarchy defined." />;
  }

  return (
    <div
      className={embedded
        ? "org-chart-shell flex min-h-0 flex-1 flex-col"
        : "flex h-(--sz-calc-38) min-h-(--sz-420px) flex-col md:h-full md:min-h-0"}
    >
      {actionsRef ? null : controlsContainer ? createPortal(controls, controlsContainer) : !embedded ? <div className="mb-2 flex justify-end">{controls}</div> : null}
      {!embedded && (showImport || showExport) ? (
        <div className="mb-2 flex shrink-0 flex-wrap items-center justify-start gap-2">
        {showImport ? (
          <Link to="/company/import">
            <Button variant="outline" size="sm">
              <Upload className="mr-1.5 h-3.5 w-3.5" />
              Import organization
            </Button>
          </Link>
        ) : null}
        {showExport ? (
          <Link to="/company/export">
            <Button variant="outline" size="sm">
              <Download className="mr-1.5 h-3.5 w-3.5" />
              Export organization
            </Button>
          </Link>
        ) : null}
        </div>
      ) : null}
      <div
        ref={containerRef}
        data-testid="org-chart-viewport"
        className="org-chart-canvas w-full flex-1 min-h-0 overflow-hidden relative"
        style={{
          cursor: dragging ? "grabbing" : "grab",
          touchAction: "none",
          overscrollBehavior: "contain",
        }}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        <div ref={summaryRef} className="org-live-summary absolute inset-x-0 flex flex-wrap items-center justify-between gap-2 bg-background px-6 py-3" style={{ top: toolbarHeight }}
          onMouseDown={event => event.stopPropagation()} onTouchStart={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}>
          <div className="flex flex-wrap gap-3 text-sm" role="status" aria-label="Agent status summary">
            <span title="Includes working agents with a free parallel slot">Available <strong>{!liveEvidenceReady && (liveQuery.data || liveQuery.error) ? "?" : liveQuery.data?.agents.filter(agent => agent.availability.kind === "now").length ?? "…"}</strong></span>
            <span>Working <strong>{!liveEvidenceReady && liveQuery.data ? "?" : liveQuery.data?.agents.filter(agent => agent.status === "working").length ?? "…"}</strong></span>
            <span>Blocked <strong>{!liveEvidenceReady && liveQuery.data ? "?" : liveQuery.data?.agents.filter(agent => agent.status === "blocked").length ?? "…"}</strong></span>
            <span className="text-muted-foreground">{liveQuery.data?.agents.length ?? agents?.length ?? 0} agents</span>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">Review period
            <select aria-label="Review period" className="rounded-md border border-input bg-background p-2 text-base text-foreground sm:text-sm" value={days} onChange={event => setDays(Number(event.target.value))}>
              <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option>
            </select>
          </label>
          <div className="w-full text-xs text-muted-foreground">
            {liveQuery.error ? <span role="alert">Live evidence could not be refreshed. Availability is unknown. <button className="underline" onClick={liveView.retry}>Retry live data</button></span>
              : liveQuery.data && !liveEvidenceReady ? <span role="status">Live updates are paused. Availability is unknown; recorded chart details are retained. <button className="underline" onClick={liveView.retry}>Retry live data</button></span>
              : liveQuery.data ? `Updated ${formatDateTime(new Date(liveQuery.data.evaluatedAt), { includeSeconds: true, includeTimeZone: true })} · Availability is advisory · Pan/zoom to inspect; Fit shows the whole team` : "Loading runtime evidence…"}
          </div>
          {(external.eligible || external.forbidden) && <div className="w-full text-xs text-muted-foreground" aria-label="External observation summary">
            {external.forbidden ? <span>External observer access denied. <button className="underline" disabled={external.rechecking} onClick={external.retry}>Recheck access</button></span>
              : <><span>External enrolled agents shown: {external.items.length} · recorded evidence: {external.items.filter(item => item.agent.observation !== null).length} · classified working: {external.items.filter(item => externalEvidence(item).state === 'working').length}. Native metrics above are separate.</span>
                {external.loading && <span> Loading recorded sources…</span>}
                {external.failed && <span> External evidence could not be refreshed. <button className="underline" onClick={external.retry}>Retry external evidence</button></span>}
                {!external.loading && !external.items.length && !external.failed && <span> No external observations enrolled.</span>}</>}
          </div>}
        </div>
        {/* SVG layer for edges */}
        <svg
          className="absolute inset-0 pointer-events-none"
          style={{
            width: "100%",
            height: "100%",
          }}
        >
          <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
            {edges.map(({ parent, child, path }) => {
              return (
                <path
                  key={`${parent.id}-${child.id}`}
                  d={path}
                  fill="none"
                  className="org-reporting-edge"
                  data-external-reporting-edge={externalById.has(parent.id) && externalById.has(child.id) ? true : undefined}
                  data-filter-match={matchingAgentIds && !externalById.has(parent.id) ? matchingAgentIds.has(parent.id) && matchingAgentIds.has(child.id) : undefined}
                />
              );
            })}
          </g>
        </svg>

        {/* Card layer */}
        <div
          data-testid="org-chart-card-layer"
          className="org-chart-cards absolute inset-0"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "0 0",
          }}
        >
          {allNodes.map((node) => {
            const observed = externalById.get(node.id);
            if (observed) return <ExternalObserverCard key={node.id} item={observed} selected={selectedExternalId === node.id}
              style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
              onOpen={trigger => { externalTrigger.current = trigger; setSelectedAgentId(null); setSelectedExternalId(node.id); }}
              onClickCapture={event => { if (!suppressNextCardClick.current) return; suppressNextCardClick.current = false; event.preventDefault(); event.stopPropagation(); }}
              onFocus={event => {
                if (event.target !== event.currentTarget || !containerRef.current) return;
                const card = event.currentTarget.getBoundingClientRect(), area = containerRef.current.getBoundingClientRect();
                if (card.left < area.left || card.right > area.right || card.top < area.top + topInset || card.bottom > area.bottom)
                  setPan({ x: area.width / 2 - (node.x + node.width / 2) * zoom, y: topInset + (area.height - topInset) / 2 - (node.y + node.height / 2) * zoom });
              }} />;
            const agent = agentMap.get(node.id);
            const live = liveById.get(node.id);
            const adapterType = agent ? agentDisplayAdapterType(agent) : undefined;
            const modelLabel = configuredModelLabel(agent?.adapterConfig);
            const operations = operationLabels(live?.operations, !liveEvidenceReady);
            const currentTasks = live?.operations?.currentTasks ?? live?.activeTasks ?? [];
            const visibleTasks = [...new Map(currentTasks.filter(task => task.taskId).map(task => [task.taskId, task])).values()];
            const statusLabel = live && liveEvidenceReady ? orgStatusLabels[live.status] : "Unknown";
            const availability = availabilityLabel(live?.availability, Date.now(), !liveEvidenceReady);
            const starPending = membershipMutation.isPending && membershipMutation.variables?.resourceId === node.id;
            const openAgent = () => { setSelectedExternalId(null); setSelectedAgentId(node.id); };
            return (
              <Card key={node.id} data-org-card data-org-agent-id={node.id} data-leader={node.leader} data-tier={node.tier} data-depth={node.depth}
                data-filter-match={matchingAgentIds ? matchingAgentIds.has(node.id) : undefined}
                interactive role="button" tabIndex={0} aria-haspopup="dialog" aria-expanded={selectedAgentId === node.id}
                aria-label={`${node.name}: ${statusLabel}. ${availability}. Open activity and availability`}
                className="org-chart-agent-card org-live-agent-card absolute select-none"
                onKeyDown={event => { if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) { event.preventDefault(); openAgent(); } }}
                onFocus={event => {
                  if (event.target !== event.currentTarget || !containerRef.current) return;
                  const card = event.currentTarget.getBoundingClientRect(), viewport = containerRef.current.getBoundingClientRect();
                  if (card.left < viewport.left || card.right > viewport.right || card.top < viewport.top + topInset || card.bottom > viewport.bottom) {
                    setPan({ x: viewport.width / 2 - (node.x + node.width / 2) * zoom, y: topInset + (viewport.height - topInset) / 2 - (node.y + node.height / 2) * zoom });
                  }
                }}
                style={{ left: node.x, top: node.y, width: node.width, height: node.height }} onClick={openAgent}
                onClickCapture={event => { if (!suppressNextCardClick.current) return; suppressNextCardClick.current = false; event.preventDefault(); event.stopPropagation(); }}>
                <div className="flex min-w-0 items-center gap-2">
                  <span title={[adapterType, modelLabel].filter(Boolean).join(" · ")}><AgentAvatar agent={agent ?? { id: node.id, name: node.name }} size={32} /></span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold" title={node.name}>{node.name}</div>
                    <div className="truncate text-xs text-muted-foreground" title={agent?.title || roleLabel(node.role)}>{agent?.title || roleLabel(node.role)}</div>
                  </div>
                  <StarToggle size="button" starred={starredAgents.has(node.id)} resourceName={node.name} pending={starPending}
                    error={
                        membershipMutation.isError && membershipMutation.variables?.resourceId === node.id // query-error-ok: mutation feedback; cached cards remain visible
                      }
                    onToggle={starred => membershipMutation.mutate({ resourceType: "agent", resourceId: node.id, resourceName: node.name, starred })} />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="truncate text-muted-foreground" title="Recorded availability forecast, not remaining usage allowance">{availability}</span>
                  <Badge variant="outline" className="org-live-status" data-status={liveEvidenceReady ? live?.status : "unknown"}>{statusLabel}</Badge>
                  {live && live.activeCount > 1 && <span>{live.activeCount} active runs</span>}
                  {!!live?.queuedCount && <span>{live.queuedCount} queued</span>}
                </div>
                <div className="org-operation-line" title={`${adapterType ?? "Type not reported"} · Configured: ${modelLabel}`}>
                  {adapterType ?? "Type not reported"} · Configured: {modelLabel}
                </div>
                <div className="org-operation-line" title={`Recorded billing: ${operations.billing}`}>Recorded billing: {operations.billing}</div>
                <div className="org-operation-line" title={operations.allowanceNote ?? undefined}>Remaining allowance: {operations.remaining}{operations.shared && <span> · Shared account</span>}</div>
                <div className="org-operation-line">Resets: {operations.resetsAt === null ? "Not reported" : <time dateTime={new Date(operations.resetsAt).toISOString()} title={new Date(operations.resetsAt).toISOString()}>{formatDateTime(new Date(operations.resetsAt), { includeTimeZone: true })}</time>}</div>
                <div className="org-operation-line" title={operations.idleReason ?? availability}>
                  {operations.idleReason ?? (liveEvidenceReady && live?.status === "available" ? "Idle reason not recorded" : availability)}
                </div>
                <div className="org-operation-tasks text-xs" aria-label={liveEvidenceReady ? "Current tasks" : "Last recorded tasks"}>
                  {visibleTasks.length ? <>
                    {visibleTasks.slice(0, 2).map(task => <div className="truncate" key={task.taskId} title={task.title}><TaskLink item={task} /></div>)}
                    {visibleTasks.length > 2 && <button type="button" className="text-left underline underline-offset-2" onClick={event => { event.stopPropagation(); openAgent(); }}>View all {visibleTasks.length} tasks</button>}
                  </> : <span className="text-muted-foreground">No visible current tasks recorded</span>}
                </div>

              </Card>
            );
          })}
        </div>
        {showTasks && <>
          <svg className="org-task-overlay absolute inset-0 size-full pointer-events-none" aria-hidden>
            <defs>
              <mask id={taskMaskId}>
                <rect width="100%" height="100%" className="org-task-mask-open" />
                {allNodes.map(node => <rect key={node.id} className="org-task-mask-card" x={pan.x + node.x * zoom} y={pan.y + node.y * zoom} width={node.width * zoom} height={node.height * zoom} />)}
              </mask>
            </defs>
            <g mask={`url(#${taskMaskId})`}>
              {taskLinks.map((link, index) => {
                const lane = pan.x + (link.node.x - geometry.gap * (0.25 + (index + 1) / (taskLinks.length + 1) * 0.5)) * zoom;
                const track = topInset + geometry.padding * zoom * (index + 1) / (taskLinks.length + 1);
                const targetX = pan.x + link.node.x * zoom;
                const targetY = pan.y + (link.node.y + link.node.height / 2) * zoom;
                return <path key={link.key} className="org-task-edge" d={`M ${link.x} ${taskLabelY + geometry.taskHeight} V ${track} H ${lane} V ${targetY} H ${targetX}`} fill="none" />;
              })}
            </g>
          </svg>
          <div className="org-task-band absolute inset-x-0" style={{ top: toolbarHeight }}>
            <div className="org-task-legend text-xs text-muted-foreground" role="status">
              {simulateTasks ? `${tasks.length} simulated running tasks · preview only`
                : taskRunsView.kind === "error" ? <QueryErrorState size="inline" error={taskRunsView.error} action="load running tasks" onRetry={taskRunsView.retry} />
                : taskTitlesView.kind === "error" && taskIds.length ? <QueryErrorState size="inline" error={taskTitlesView.error} action="load task titles" onRetry={taskTitlesView.retry} />
                : taskRunsView.kind === "stale" ? "Task updates paused while reconnecting…"
                : taskRunsQuery.isPending || taskRunsView.kind === "reconnecting" ? "Loading running tasks…" : tasks.length ? `${tasks.length} running ${tasks.length === 1 ? "task" : "tasks"}${(taskRunsQuery.data?.length ?? 0) >= 100 ? " · showing first 100 runs" : ""}` : "No running tasks"}
            </div>
            <div className="org-task-strip" onScroll={event => setTaskScroll(event.currentTarget.scrollLeft)} onWheel={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
              onTouchStart={event => { event.stopPropagation(); taskTouchX.current = event.touches[0]?.clientX ?? null; }}
              onTouchMove={event => {
                event.stopPropagation();
                const x = event.touches[0]?.clientX;
                if (taskTouchX.current !== null && x !== undefined) event.currentTarget.scrollLeft += taskTouchX.current - x;
                taskTouchX.current = x ?? null;
              }}
              onTouchEnd={event => { event.stopPropagation(); taskTouchX.current = null; }}
              onTouchCancel={event => { event.stopPropagation(); taskTouchX.current = null; }}>
              <div className="relative h-full" style={{ width: Math.max(viewport.width, taskContentWidth + geometry.padding * 2) }}>
                {tasks.map((task, index) => {
                  const labelProps = {
                    "data-org-task": true,
                    title: `${simulateTasks ? "Simulated task" : task.identifier ?? "Task"} · ${task.title} · Working: ${task.agentIds.map(id => agentMap.get(id)?.name ?? "Agent").join(", ")}`,
                    className: "org-task-label absolute flex items-center gap-1.5 rounded px-2 text-xs text-muted-foreground no-underline hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    style: { left: taskStartX + index * (taskWidth + taskGap), width: taskWidth, height: geometry.taskHeight },
                    children: <><Paperclip className="size-3 shrink-0" /><span className="truncate">{task.title}</span></>,
                  };
                  return simulateTasks ? <span key={task.id} {...labelProps} /> : <Link key={task.id} to={`/issues/${task.identifier ?? task.id}`} {...labelProps} />;
                })}
              </div>
            </div>
          </div>
        </>}
      </div>
      {selectedAgentId && agentMap.has(selectedAgentId) && <OrgAgentDetails key={`${selectedCompanyId}:${selectedAgentId}`} companyId={selectedCompanyId} agent={agentMap.get(selectedAgentId)!} days={days} onClose={() => setSelectedAgentId(null)} />}
      {selectedExternalId && externalById.has(selectedExternalId) && <ExternalObserverDetails key={`${selectedCompanyId}:${selectedExternalId}`}
        item={externalById.get(selectedExternalId)!} onClose={() => setSelectedExternalId(null)}
        returnFocus={() => { if (externalTrigger.current?.isConnected) externalTrigger.current.focus(); }} />}
    </div>
  );
}

const roleLabels: Record<string, string> = AGENT_ROLE_LABELS;

function roleLabel(role: string): string {
  return roleLabels[role] ?? role;
}
