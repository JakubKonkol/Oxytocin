import '@xyflow/react/dist/base.css';
import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  Handle,
  MiniMap,
  type Node,
  type NodeChangeset,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from '@xyflow/react';
import { AlertTriangle, CheckCircle2, CircleDashed, Loader2, PauseCircle, Repeat, XCircle } from 'lucide-react';
import {
  createContext,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CLI_INFO } from '@shared/ensemble/clis';
import { agentChoiceLabel, choiceValue, withAgentChoice, workflowAgentChoices } from '@shared/workflows/agent-choices';
import { type Catalog, str, widgetValue } from '@shared/workflows/catalog';
import { inputDef, outputType } from '@shared/workflows/graph';
import type {
  AgentSpec,
  NodeExecution,
  NodeTypeDef,
  PortDef,
  WidgetDef,
  Workflow,
  WorkflowNode,
  WorkflowRun,
} from '@shared/workflows/schema';
import { canConnect, type PortType, typeColorVar } from '@shared/workflows/types';
import { resolveAgent, type Problem } from '@shared/workflows/validate';
import { cn } from '../../lib/cn';
import { AgentOptions, useAiAgentsState } from './agent-picker';
import { connect, removeLinks, removeNodes } from './editing';
import { formatCost, latestExec, NODE_STATUS_LABELS, statusTone } from './run-model';

/** The graph editor and the run view (`@xyflow/react`). The workflow is the source of truth; the canvas mirrors it. */

export interface CanvasApi {
  wf: Workflow;
  catalog: Catalog;
  run?: WorkflowRun | undefined;
  problems: Problem[];
  readOnly: boolean;
  /** An edit of the workflow (`coalesce`: typing, merged into one undo step). */
  onEdit?: (update: (wf: Workflow) => Workflow, coalesce?: boolean) => void;
  onConnectError?: (reason: string) => void;
  onOpenExec?: (key: string) => void;
  onSelectionChange?: (nodeIds: string[]) => void;
  /** Double-click on the empty canvas (flow coordinates). */
  onPaneDoubleClick?: (pos: [number, number]) => void;
  onDropType?: (type: string, pos: [number, number]) => void;
  /** Whether the canvas has the keyboard focus (Delete removes the selection only then). */
  keyboard?: boolean;
  /** Buttons inside a node in run mode (approval, retry). */
  nodeActions?: (nodeId: string, exec: NodeExecution | undefined) => ReactNode;
}

const Ctx = createContext<CanvasApi | null>(null);
const useCanvas = () => useContext(Ctx)!;

export const NODE_DRAG_TYPE = 'application/x-oxy-workflow-node';

const portColor = (t: PortType) => `var(${typeColorVar(t)})`;
const accent = (color: string | undefined) =>
  `var(--project-${['blue', 'green', 'amber', 'red', 'violet', 'sky', 'pink', 'teal'].indexOf(color ?? 'blue')})`;

// ── node card ────────────────────────────────────────────────────────────────────────────────────────────────

type WfNode = Node<{ nodeId: string }, 'wf'>;
type GroupNode = Node<{ groupId: string }, 'wfGroup'>;
type NoteNode = Node<{ noteId: string }, 'wfNote'>;

function StatusIcon({ exec }: { exec: NodeExecution | undefined }) {
  const s = exec?.status;
  if (s === 'running' || s === 'starting') return <Loader2 size={12} className="animate-spin text-accent" />;
  if (s === 'done') return <CheckCircle2 size={12} className="text-success" />;
  if (s === 'failed' || s === 'stopped') return <XCircle size={12} className="text-danger" />;
  if (s === 'waiting-user') return <PauseCircle size={12} className="text-warning" />;
  return <CircleDashed size={12} className="text-fg-muted" />;
}

function WidgetRow({
  node,
  def,
  w,
  readOnly,
  onChange,
}: {
  node: WorkflowNode;
  def: NodeTypeDef;
  w: WidgetDef;
  readOnly: boolean;
  onChange: (value: unknown, coalesce?: boolean) => void;
}) {
  const value = widgetValue(def, node.widgets, w.name);
  const common = 'nodrag min-w-0 flex-1 rounded-badge border border-line bg-input px-1.5 text-small text-fg';
  const testId = `wf-widget-${node.id}-${w.name}`;
  let control: ReactNode;
  switch (w.kind) {
    case 'toggle':
      control = (
        <input
          type="checkbox"
          data-testid={testId}
          aria-label={w.label}
          className="nodrag"
          disabled={readOnly}
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
      );
      break;
    case 'select':
      control = (
        <select
          data-testid={testId}
          aria-label={w.label}
          className={cn(common, 'h-6')}
          disabled={readOnly}
          value={str(value, w.default)}
          onChange={(e) => onChange(e.target.value)}
        >
          {w.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'number':
      control = (
        <input
          type="number"
          data-testid={testId}
          aria-label={w.label}
          className={cn(common, 'h-6')}
          disabled={readOnly}
          value={typeof value === 'number' ? value : w.default}
          {...(w.min !== undefined ? { min: w.min } : {})}
          {...(w.max !== undefined ? { max: w.max } : {})}
          onChange={(e) => onChange(Number(e.target.value), true)}
        />
      );
      break;
    default: {
      const multiline = w.kind === 'text' && w.multiline;
      control = multiline ? (
        <textarea
          data-testid={testId}
          aria-label={w.label}
          rows={w.name === 'skill' ? 5 : 2}
          className={cn(common, 'nowheel resize-y py-1 font-mono')}
          readOnly={readOnly}
          placeholder={w.label}
          value={str(value, '')}
          onChange={(e) => onChange(e.target.value, true)}
        />
      ) : (
        <input
          data-testid={testId}
          aria-label={w.label}
          className={cn(common, 'h-6')}
          readOnly={readOnly}
          value={str(value, '')}
          onChange={(e) => onChange(e.target.value, true)}
        />
      );
    }
  }
  return (
    <label className={cn('flex gap-2 px-2.5', w.kind === 'text' && w.multiline ? 'flex-col' : 'items-center')}>
      <span className="w-20 flex-none truncate text-small text-fg-muted" title={w.label}>
        {w.label}
      </span>
      {control}
    </label>
  );
}

function AgentRows({
  node,
  wf,
  readOnly,
  onChange,
}: {
  node: WorkflowNode;
  wf: Workflow;
  readOnly: boolean;
  onChange: (agent: AgentSpec | 'inherit') => void;
}) {
  const inherit = !node.agent || node.agent === 'inherit';
  const spec = resolveAgent(wf, node);
  const info = CLI_INFO[spec.launch];
  const state = useAiAgentsState();
  const choices = workflowAgentChoices(state, spec);
  const profile = !!spec.launchId?.startsWith('ai:profile:');
  const sel = 'nodrag h-6 min-w-0 flex-1 rounded-badge border border-line bg-input px-1.5 text-small text-fg';
  return (
    <div className="flex flex-col gap-1 border-b border-line-subtle pb-1.5">
      <label className="flex items-center gap-2 px-2.5">
        <span className="w-20 flex-none text-small text-fg-muted">agent</span>
        <select
          className={sel}
          aria-label="Agent"
          data-testid={`wf-agent-${node.id}`}
          disabled={readOnly}
          value={inherit ? 'inherit' : choiceValue(spec)}
          title={agentChoiceLabel(state, spec)}
          onChange={(e) => {
            const choice = choices.find((c) => c.value === e.target.value);
            onChange(choice ? withAgentChoice(spec, choice) : 'inherit');
          }}
        >
          <option value="inherit">Workflow default · {agentChoiceLabel(state, wf.defaults.agent)}</option>
          <AgentOptions choices={choices} />
        </select>
      </label>
      {!inherit && profile && <div className="truncate px-2.5 text-small text-fg-muted">model of the API profile</div>}
      {!inherit && (
        <>
          {!profile && (
            <label className="flex items-center gap-2 px-2.5">
              <span className="w-20 flex-none text-small text-fg-muted">model</span>
              <select
                className={sel}
                aria-label="Model"
                disabled={readOnly}
                value={spec.model ?? ''}
                onChange={(e) => onChange({ ...spec, model: e.target.value || undefined })}
              >
                <option value="">default</option>
                {info.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {info.efforts.length > 0 && (
            <label className="flex items-center gap-2 px-2.5">
              <span className="w-20 flex-none text-small text-fg-muted">effort</span>
              <select
                className={sel}
                aria-label="Effort"
                disabled={readOnly}
                value={spec.effort ?? ''}
                onChange={(e) => onChange({ ...spec, effort: e.target.value || undefined })}
              >
                <option value="">default</option>
                {info.efforts.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
      {inherit && (
        <div className="truncate px-2.5 text-small text-fg-muted">
          {spec.model ?? (profile ? 'model of the API profile' : 'default model')}
          {spec.effort ? ` · ${spec.effort}` : ''}
        </div>
      )}
    </div>
  );
}

function PortRow({ port, side, type, linked }: { port: PortDef; side: 'in' | 'out'; type: PortType; linked: boolean }) {
  const optional = side === 'in' && port.required === false;
  return (
    <div className={cn('relative flex h-6 items-center gap-1.5 px-2.5 text-small', side === 'out' && 'justify-end')}>
      <Handle
        type={side === 'in' ? 'target' : 'source'}
        position={side === 'in' ? Position.Left : Position.Right}
        id={`${side}:${port.name}`}
        data-testid={`wf-port-${side}-${port.name}`}
        className={cn('wf-handle', optional && !linked && 'wf-handle-optional', port.list && 'wf-handle-list')}
        style={{ ['--wf-port' as string]: portColor(type) }}
        title={`${port.label} · ${type}${optional ? ' (optional)' : ''}${port.description ? `\n${port.description}` : ''}`}
      />
      <span className={cn('truncate', optional ? 'text-fg-muted' : 'text-fg-secondary')}>{port.label}</span>
      <span className="flex-none font-mono text-[10px]" style={{ color: portColor(type) }}>
        {type === '*' ? 'any' : type}
      </span>
    </div>
  );
}

const WorkflowNodeCard = memo(function WorkflowNodeCard({ data, selected }: NodeProps<WfNode>) {
  const api = useCanvas();
  const node = api.wf.nodes.find((n) => n.id === data.nodeId);
  if (!node) return null;
  const def = api.catalog.get(node.type);
  const exec = api.run ? latestExec(api.run, node.id) : undefined;
  const problems = api.problems.filter((p) => p.nodeId === node.id);
  const errors = problems.filter((p) => p.severity === 'error');
  const title = node.title || def?.title || node.type;
  const edit = (update: (n: WorkflowNode) => WorkflowNode, coalesce?: boolean) =>
    api.onEdit?.((wf) => ({ ...wf, nodes: wf.nodes.map((n) => (n.id === node.id ? update(n) : n)) }), coalesce);
  const linkedIn = new Set(api.wf.links.filter((l) => l.to[0] === node.id).map((l) => l.to[1]));
  const widgetPorts = new Set(def?.inputs.filter((p) => p.widget).map((p) => p.widget!) ?? []);
  const tone = statusTone(exec?.status);
  return (
    <div
      data-testid="wf-node"
      data-node-id={node.id}
      data-node-type={node.type}
      data-mode={node.mode}
      data-status={exec?.status ?? ''}
      className={cn(
        'wf-node relative flex flex-col rounded-card border bg-card text-ui text-fg shadow-elevated',
        selected ? 'border-line-focus' : errors.length ? 'border-danger' : 'border-line',
        node.mode === 'bypassed' && 'wf-node-bypassed',
        node.mode === 'muted' && 'wf-node-muted',
        tone === 'active' && 'wf-node-running',
        tone === 'warning' && 'border-warning',
        tone === 'danger' && 'border-danger',
      )}
      style={{ ['--wf-accent' as string]: accent(node.color ?? def?.color) }}
    >
      <div className="wf-node-title flex items-center gap-1.5 rounded-t-card border-b border-line-subtle px-2.5 py-1.5">
        {api.run && <StatusIcon exec={exec} />}
        <span className="min-w-0 flex-1 truncate font-semibold" title={def?.description}>
          {title}
        </span>
        {node.title && def && <span className="flex-none text-[10px] text-fg-muted">{def.title}</span>}
        {node.mode !== 'active' && (
          <span
            data-testid="wf-node-mode"
            className={cn(
              'flex-none rounded-badge border px-1 text-[10px]',
              node.mode === 'bypassed' ? 'border-agent/50 text-agent' : 'border-line text-fg-muted',
            )}
          >
            {node.mode === 'bypassed' ? 'Bypassed' : 'Muted'}
          </span>
        )}
      </div>
      {errors.length > 0 && (
        <div
          className="flex items-start gap-1 px-2.5 pt-1 text-small text-danger"
          title={errors.map((e) => e.message).join('\n')}
        >
          <AlertTriangle size={11} className="mt-0.5 flex-none" />
          <span className="line-clamp-2">{errors[0]!.message}</span>
        </div>
      )}
      {!def ? (
        <div className="p-2.5 text-small text-danger">Unknown node type {node.type}</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-1 py-1">
            <div className="flex min-w-0 flex-col">
              {def.inputs
                .filter((p) => !p.widget || linkedIn.has(p.name) || node.widgetInputs?.includes(p.widget))
                .map((p) => (
                  <PortRow key={p.name} port={p} side="in" type={p.type} linked={linkedIn.has(p.name)} />
                ))}
            </div>
            <div className="flex min-w-0 flex-col">
              {def.outputs.map((p) => (
                <PortRow
                  key={p.name}
                  port={p}
                  side="out"
                  type={outputType(api.wf, api.catalog, node.id, p.name)}
                  linked={false}
                />
              ))}
            </div>
          </div>
          {api.run && exec ? (
            <div
              className="flex flex-col gap-1 border-t border-line-subtle px-2.5 py-1.5 text-small"
              data-testid="wf-node-run"
            >
              <div className="flex items-center gap-1.5">
                <span data-testid="wf-node-status" className="text-fg-secondary">
                  {NODE_STATUS_LABELS[exec.status]}
                  {exec.iteration ? ` · #${exec.iteration}` : ''}
                </span>
                <span className="min-w-0 flex-1" />
                {exec.agent?.costUsd ? <span className="text-fg-muted">{formatCost(exec.agent.costUsd)}</span> : null}
              </div>
              {exec.outcome && <div className="truncate text-fg">{exec.outcome}</div>}
              {exec.agent?.progress && exec.status === 'running' && (
                <div className="truncate text-fg-muted">{exec.agent.progress}</div>
              )}
              {(exec.error || exec.reason) && (
                <div className="line-clamp-2 text-danger" title={exec.error ?? exec.reason}>
                  {exec.error ?? exec.reason}
                </div>
              )}
              {api.nodeActions?.(node.id, exec)}
            </div>
          ) : (
            !api.run && (
              <div className="flex flex-col gap-1.5 border-t border-line-subtle py-1.5">
                {def.executor.kind === 'agent' && (
                  <AgentRows
                    node={node}
                    wf={api.wf}
                    readOnly={api.readOnly}
                    onChange={(agent) => edit((n) => ({ ...n, agent }))}
                  />
                )}
                {def.widgets
                  .filter(
                    (w) =>
                      !(widgetPorts.has(w.name) && linkedIn.has(def.inputs.find((p) => p.widget === w.name)!.name)),
                  )
                  .map((w) => (
                    <WidgetRow
                      key={w.name}
                      node={node}
                      def={def}
                      w={w}
                      readOnly={api.readOnly}
                      onChange={(value, coalesce) =>
                        edit((n) => ({ ...n, widgets: { ...n.widgets, [w.name]: value } }), coalesce)
                      }
                    />
                  ))}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
});

function LoopGroupNode({ data }: NodeProps<GroupNode>) {
  const api = useCanvas();
  const g = api.wf.groups.find((x) => x.id === data.groupId);
  if (!g) return null;
  const state = api.run?.loops[g.id];
  const until = g.loop?.until;
  return (
    <div
      data-testid="wf-group"
      data-group-id={g.id}
      className="wf-group h-full w-full rounded-card border-2 border-dashed"
      style={{ ['--wf-accent' as string]: accent(g.color) }}
    >
      <div className="wf-group-title flex items-center gap-1.5 rounded-t-card px-2.5 py-1 text-small font-semibold text-fg">
        {g.loop && <Repeat size={12} />}
        <span className="truncate">{g.title || (g.loop ? 'Loop' : 'Group')}</span>
        {g.loop && (
          <span className="truncate font-normal text-fg-secondary">
            up to {g.loop.maxIterations}×{until ? ` · until ${until.node}.${until.port} = ${until.equals}` : ''}
            {g.loop.finalCheck ? ' · final check' : ''} · at limit: {g.loop.onLimit}
          </span>
        )}
        <span className="min-w-0 flex-1" />
        {state && (
          <span data-testid="wf-group-iteration" className="flex-none font-normal text-fg-secondary">
            {state.done ? 'done' : `iteration ${state.iteration} / ${state.limit}`}
          </span>
        )}
      </div>
    </div>
  );
}

function StickyNote({ data }: NodeProps<NoteNode>) {
  const api = useCanvas();
  const note = api.wf.notes.find((n) => n.id === data.noteId);
  if (!note) return null;
  return (
    <textarea
      aria-label="Note"
      className="wf-note nodrag nowheel h-full w-full resize-none rounded-card border border-warning/40 bg-warning/10 p-2 text-small text-fg"
      readOnly={api.readOnly}
      value={note.text}
      onChange={(e) =>
        api.onEdit?.(
          (wf) => ({ ...wf, notes: wf.notes.map((n) => (n.id === note.id ? { ...n, text: e.target.value } : n)) }),
          true,
        )
      }
    />
  );
}

const nodeTypes = { wf: WorkflowNodeCard, wfGroup: LoopGroupNode, wfNote: StickyNote };

// ── canvas ───────────────────────────────────────────────────────────────────────────────────────────────────

type AnyNode = WfNode | GroupNode | NoteNode;

function toNodes(wf: Workflow, previous: Map<string, AnyNode>, readOnly: boolean): AnyNode[] {
  const keep = (id: string) => {
    const p = previous.get(id);
    return p ? { selected: p.selected ?? false, ...(p.measured ? { measured: p.measured } : {}) } : {};
  };
  const groups: GroupNode[] = wf.groups.map((g) => ({
    id: `group:${g.id}`,
    type: 'wfGroup',
    position: { x: g.bounds[0], y: g.bounds[1] },
    style: { width: g.bounds[2], height: g.bounds[3] },
    data: { groupId: g.id },
    zIndex: -1,
    draggable: !readOnly,
    connectable: false,
    ...keep(`group:${g.id}`),
  }));
  const notes: NoteNode[] = wf.notes.map((n) => ({
    id: `note:${n.id}`,
    type: 'wfNote',
    position: { x: n.bounds[0], y: n.bounds[1] },
    style: { width: n.bounds[2], height: n.bounds[3] },
    data: { noteId: n.id },
    zIndex: -1,
    draggable: !readOnly,
    connectable: false,
    ...keep(`note:${n.id}`),
  }));
  const nodes: WfNode[] = wf.nodes.map((n) => ({
    id: n.id,
    type: 'wf',
    position: { x: n.pos[0], y: n.pos[1] },
    data: { nodeId: n.id },
    draggable: !readOnly,
    connectable: !readOnly,
    deletable: !readOnly,
    ...keep(n.id),
  }));
  return [...groups, ...notes, ...nodes];
}

function toEdges(wf: Workflow, catalog: Catalog, run: WorkflowRun | undefined): Edge[] {
  return wf.links.map((l) => {
    const type = outputType(wf, catalog, l.from[0], l.from[1]);
    const used = run ? !!latestExec(run, l.from[0])?.outputs[l.from[1]] : true;
    return {
      id: l.id,
      source: l.from[0],
      sourceHandle: `out:${l.from[1]}`,
      target: l.to[0],
      targetHandle: `in:${l.to[1]}`,
      ...(l.carried ? { label: '⟳ carried', labelStyle: { fill: 'var(--text-muted)', fontSize: 10 } } : {}),
      style: {
        stroke: portColor(type),
        strokeWidth: 2,
        opacity: used ? 1 : 0.35,
        ...(l.carried ? { strokeDasharray: '6 4' } : {}),
      },
      deletable: true,
    };
  });
}

function CanvasInner(api: CanvasApi & { testId: string }) {
  const { wf, catalog, readOnly } = api;
  const flow = useReactFlow();
  const [nodes, setNodes] = useState<AnyNode[]>(() => toNodes(wf, new Map(), readOnly));
  // The workflow changed (an edit, undo): rebuild the mirror, keeping selection and measured sizes.
  const [source, setSource] = useState({ wf, readOnly });
  if (source.wf !== wf || source.readOnly !== readOnly) {
    setSource({ wf, readOnly });
    setNodes(toNodes(wf, new Map(nodes.map((n) => [n.id, n])), readOnly));
  }
  const edges = useMemo(() => toEdges(wf, catalog, api.run), [wf, catalog, api.run]);
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || nodes.length === 0) return;
    fitted.current = true;
    requestAnimationFrame(() => void flow.fitView({ padding: 0.15, maxZoom: 1 }));
  }, [flow, nodes.length]);

  const onNodesChange = useCallback((changes: NodeChangeset<AnyNode>) => {
    // Deletions go through onDelete (the workflow), never straight into the mirrored nodes.
    const safe = changes.toArray().filter((c) => c.type !== 'remove');
    setNodes((current) => {
      const next = [...current];
      const byId = new Map(next.map((n, i) => [n.id, i]));
      for (const c of safe) {
        const i = 'id' in c ? byId.get(c.id) : undefined;
        if (i === undefined) continue;
        const n = next[i]!;
        if (c.type === 'position' && c.position) next[i] = { ...n, position: c.position, dragging: !!c.dragging };
        else if (c.type === 'select') next[i] = { ...n, selected: c.selected };
        else if (c.type === 'dimensions' && c.dimensions) next[i] = { ...n, measured: c.dimensions };
      }
      return next;
    });
  }, []);

  const onNodeDragStop = useCallback(
    (_e: unknown, _node: AnyNode, dragged: AnyNode[]) => {
      api.onEdit?.((current) => {
        let next = current;
        const positions: Record<string, [number, number]> = {};
        for (const n of dragged) {
          if (n.type === 'wf') positions[n.id] = [n.position.x, n.position.y];
          else if (n.type === 'wfGroup') {
            const g = next.groups.find((x) => x.id === n.data.groupId);
            if (!g) continue;
            const dx = Math.round(n.position.x - g.bounds[0]);
            const dy = Math.round(n.position.y - g.bounds[1]);
            const members = new Set(g.nodes);
            next = {
              ...next,
              groups: next.groups.map((x) =>
                x.id === g.id ? { ...x, bounds: [x.bounds[0] + dx, x.bounds[1] + dy, x.bounds[2], x.bounds[3]] } : x,
              ),
              nodes: next.nodes.map((m) =>
                members.has(m.id) && !dragged.some((d) => d.id === m.id)
                  ? { ...m, pos: [m.pos[0] + dx, m.pos[1] + dy] }
                  : m,
              ),
            };
          } else if (n.type === 'wfNote')
            next = {
              ...next,
              notes: next.notes.map((x) =>
                x.id === n.data.noteId
                  ? { ...x, bounds: [Math.round(n.position.x), Math.round(n.position.y), x.bounds[2], x.bounds[3]] }
                  : x,
              ),
            };
        }
        if (Object.keys(positions).length)
          next = {
            ...next,
            nodes: next.nodes.map((m) =>
              positions[m.id] ? { ...m, pos: [Math.round(positions[m.id]![0]), Math.round(positions[m.id]![1])] } : m,
            ),
          };
        return next;
      });
    },
    [api],
  );

  const isValidConnection = useCallback(
    (c: Edge | Connection) => {
      const fromPort = c.sourceHandle?.replace(/^out:/, '');
      const toPort = c.targetHandle?.replace(/^in:/, '');
      const dst = wf.nodes.find((n) => n.id === c.target);
      const def = dst ? catalog.get(dst.type) : undefined;
      const p = def && toPort ? inputDef(def, toPort) : undefined;
      if (!fromPort || !p) return false;
      return canConnect(outputType(wf, catalog, c.source, fromPort), p.type).ok;
    },
    [wf, catalog],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      const fromPort = c.sourceHandle?.replace(/^out:/, '');
      const toPort = c.targetHandle?.replace(/^in:/, '');
      if (!fromPort || !toPort) return;
      const r = connect(wf, catalog, [c.source, fromPort], [c.target, toPort]);
      if (!r.ok) {
        api.onConnectError?.(r.reason);
        return;
      }
      api.onEdit?.(() => r.wf);
    },
    [wf, catalog, api],
  );

  const onDelete = useCallback(
    ({ nodes: ns, edges: es }: { nodes: AnyNode[]; edges: Edge[] }) => {
      if (readOnly) return;
      const nodeIds = new Set(ns.filter((n) => n.type === 'wf').map((n) => n.id));
      const groupIds = new Set(ns.filter((n) => n.type === 'wfGroup').map((n) => n.data.groupId));
      const noteIds = new Set(ns.filter((n) => n.type === 'wfNote').map((n) => n.data.noteId));
      const edgeIds = new Set(es.map((e) => e.id));
      api.onEdit?.((current) => {
        // removeNodes also clears a loop's stop condition on a deleted node.
        const next = removeLinks(removeNodes(current, [...nodeIds]), [...edgeIds]);
        return {
          ...next,
          groups: next.groups.filter((g) => !groupIds.has(g.id)),
          notes: next.notes.filter((n) => !noteIds.has(n.id)),
        };
      });
    },
    [api, readOnly],
  );

  return (
    <div
      className="wf-canvas h-full w-full"
      data-testid={api.testId}
      onDragOver={(e) => {
        if (!readOnly && e.dataTransfer.types.includes(NODE_DRAG_TYPE)) e.preventDefault();
      }}
      onDrop={(e) => {
        const type = e.dataTransfer.getData(NODE_DRAG_TYPE);
        if (!type || readOnly) return;
        e.preventDefault();
        const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        api.onDropType?.(type, [p.x, p.y]);
      }}
      onDoubleClick={(e) => {
        if (readOnly || !(e.target as HTMLElement).classList.contains('react-flow__pane')) return;
        const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        api.onPaneDoubleClick?.([p.x, p.y]);
      }}
    >
      <ReactFlow<AnyNode, Edge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onSelectionChange={({ nodes: selected }) =>
          api.onSelectionChange?.(selected.filter((n) => n.type === 'wf').map((n) => n.id))
        }
        onNodeDragStop={onNodeDragStop}
        onConnect={onConnect}
        onDelete={onDelete}
        isValidConnection={isValidConnection}
        onNodeClick={(_e, n) => {
          if (!api.run || n.type !== 'wf') return;
          const x = latestExec(api.run, n.id);
          if (x) api.onOpenExec?.(x.key);
        }}
        // Delete keys act only while this canvas has the keyboard (xyflow listens on the whole document).
        deleteKeyCode={readOnly || !api.keyboard ? null : ['Delete', 'Backspace']}
        nodesConnectable={!readOnly}
        elementsSelectable
        zoomOnDoubleClick={false}
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--wf-canvas-dot)" />
        <MiniMap pannable zoomable className="wf-minimap" />
        <Controls showInteractive={false} className="wf-controls" />
      </ReactFlow>
    </div>
  );
}

export function WorkflowCanvas(props: CanvasApi & { testId: string }) {
  // The node cards read the context: a new value only when a field changed, so cards re-render only then.
  const { wf, catalog, run, problems, readOnly, keyboard, testId } = props;
  const { onEdit, onConnectError, onOpenExec, onSelectionChange, onPaneDoubleClick, onDropType, nodeActions } = props;
  const value = useMemo(
    () => ({
      wf,
      catalog,
      run,
      problems,
      readOnly,
      keyboard,
      testId,
      onEdit,
      onConnectError,
      onOpenExec,
      onSelectionChange,
      onPaneDoubleClick,
      onDropType,
      nodeActions,
    }),
    [
      wf,
      catalog,
      run,
      problems,
      readOnly,
      keyboard,
      testId,
      onEdit,
      onConnectError,
      onOpenExec,
      onSelectionChange,
      onPaneDoubleClick,
      onDropType,
      nodeActions,
    ],
  );
  return (
    <Ctx.Provider value={value}>
      <ReactFlowProvider>
        <CanvasInner {...value} />
      </ReactFlowProvider>
    </Ctx.Provider>
  );
}
