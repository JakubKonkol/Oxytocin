import { ClipboardPaste, Play } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CLI_INFO } from '@shared/ensemble/clis';
import { scratchpadText } from '@shared/domain/ui-state';
import { type Catalog, str, widgetValue } from '@shared/workflows/catalog';
import { choiceValue, withAgentChoice, workflowAgentChoices } from '@shared/workflows/agent-choices';
import type { AgentSpec, NodeMode, Workflow } from '@shared/workflows/schema';
import { hasErrors, type Problem, resolveAgent, title } from '@shared/workflows/validate';
import { ipc } from '../../lib/ipc-client';
import { useProjectsStore } from '../../stores/projects-store';
import { useUiStore } from '../../stores/ui-store';
import { Button } from '../../ui/Button';
import { AppDialog } from '../../ui/Dialog';
import { inputSized, ModelPicker } from '../ensemble/ui';
import { AgentOptions, useAiAgentsState } from './agent-picker';
import { customCommands } from './run-model';
import { errorText } from './workflows-actions';
import { useWorkflowsStore } from './workflows-store';

/** The run dialog: inputs asked at run, optional steps, agent overrides for this run (ui.md §8). */
export function RunDialog({
  wf,
  catalog,
  projectId,
  onClose,
}: {
  wf: Workflow;
  catalog: Catalog;
  projectId: string;
  onClose: () => void;
}) {
  const project = useProjectsStore((s) => s.projects.find((p) => p.id === projectId));
  const asked = useMemo(
    () =>
      wf.nodes.filter((n) => {
        if (n.type !== 'oxy.input' || n.mode !== 'active') return false;
        const def = catalog.get(n.type)!;
        const linked = wf.links.some((l) => l.to[0] === n.id && l.to[1] === 'text');
        return !linked && widgetValue(def, n.widgets, 'askAtRun') === true;
      }),
    [wf, catalog],
  );
  const optional = useMemo(() => wf.nodes.filter((n) => catalog.get(n.type)?.optional), [wf, catalog]);
  const agentNodes = useMemo(
    () => wf.nodes.filter((n) => n.mode === 'active' && catalog.get(n.type)?.executor.kind === 'agent'),
    [wf, catalog],
  );
  const [inputs, setInputs] = useState<Record<string, string>>(() =>
    Object.fromEntries(asked.map((n) => [n.id, str(widgetValue(catalog.get(n.type)!, n.widgets, 'text'))])),
  );
  const [enabled, setEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(optional.map((n) => [n.id, n.mode === 'active'])),
  );
  const [agents, setAgents] = useState<Record<string, AgentSpec>>({});
  const aiState = useAiAgentsState();
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    ipc.invoke('workflows:check', { projectId, workflow: wf }).then(
      (p) => alive && setProblems(p),
      () => alive && setProblems([]),
    );
    return () => {
      alive = false;
    };
  }, [projectId, wf]);

  const modes = (): Record<string, NodeMode> => {
    const out: Record<string, NodeMode> = {};
    for (const n of optional) {
      const on = enabled[n.id] ?? true;
      if (on && n.mode !== 'active') out[n.id] = 'active';
      if (!on) out[n.id] = catalog.get(n.type)?.bypass ? 'bypassed' : 'muted';
    }
    return out;
  };

  // A workflow file can come from anyone (import): every command line it adds is shown before it runs.
  const commands = customCommands(wf, agentNodes, agents);
  const missing = asked.some((n) => !inputs[n.id]?.trim());
  const blocked = !problems || hasErrors(problems) || missing || busy;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const run = await ipc.invoke('workflows:run', {
        projectId,
        workflow: wf,
        inputs,
        scratchpad: scratchpadText(useUiStore.getState().state.scratchpad, projectId),
        modes: modes(),
        agents,
      });
      const store = useWorkflowsStore.getState();
      store.upsertRun(run);
      store.showRun(projectId, run.id);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <AppDialog
      testId="wf-run-dialog"
      title={`Run "${wf.name}"${project ? ` in ${project.name}` : ''}`}
      icon={<Play size={16} className="text-accent" />}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="min-w-0 flex-1 truncate text-small text-fg-muted">
            {agentNodes.length} agent step{agentNodes.length === 1 ? '' : 's'}
            {wf.settings.maxCostUsd ? ` · max $${wf.settings.maxCostUsd}` : ''}
            {wf.settings.maxDurationMin ? ` · max ${wf.settings.maxDurationMin} min` : ''}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="wf-run-start" disabled={blocked} onClick={() => void start()}>
            <Play size={13} /> Run
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {asked.map((n) => {
          const def = catalog.get(n.type)!;
          const label = str(widgetValue(def, n.widgets, 'label'), 'What should be done?');
          return (
            <label key={n.id} className="flex flex-col gap-1.5">
              <span className="text-ui font-semibold text-fg">
                {label}
                {asked.length > 1 && <span className="ml-1.5 font-normal text-fg-muted">({title(n, catalog)})</span>}
              </span>
              <textarea
                data-testid={`wf-run-input-${n.id}`}
                autoFocus={n === asked[0]}
                value={inputs[n.id] ?? ''}
                onChange={(e) => setInputs({ ...inputs, [n.id]: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !blocked) {
                    e.preventDefault();
                    void start();
                  }
                }}
                rows={5}
                className="min-h-24 resize-y rounded-control border border-line bg-input px-2 py-1.5 text-ui text-fg placeholder:text-fg-muted"
                placeholder="Describe the task…"
              />
              <div>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`wf-run-scratchpad-${n.id}`}
                  onClick={() => {
                    const text = scratchpadText(useUiStore.getState().state.scratchpad, projectId);
                    if (text.trim())
                      setInputs({ ...inputs, [n.id]: [inputs[n.id] ?? '', text].filter(Boolean).join('\n\n') });
                  }}
                >
                  <ClipboardPaste size={12} /> Insert from scratchpad
                </Button>
              </div>
            </label>
          );
        })}
        {optional.length > 0 && (
          <section className="flex flex-col gap-1.5">
            <h3 className="oxy-label">Steps</h3>
            <div className="flex flex-wrap gap-x-5 gap-y-1.5">
              {optional.map((n) => (
                <label key={n.id} className="flex items-center gap-2 text-ui text-fg">
                  <input
                    type="checkbox"
                    data-testid={`wf-run-step-${n.id}`}
                    className="accent-(--accent)"
                    checked={enabled[n.id] ?? true}
                    onChange={(e) => setEnabled({ ...enabled, [n.id]: e.target.checked })}
                  />
                  {title(n, catalog)}
                </label>
              ))}
            </div>
          </section>
        )}
        {agentNodes.length > 0 && (
          <section className="flex flex-col gap-1.5">
            <h3 className="oxy-label">Agents (for this run)</h3>
            {agentNodes.map((n) => {
              const spec = agents[n.id] ?? resolveAgent(wf, n);
              const set = (next: AgentSpec) => setAgents({ ...agents, [n.id]: next });
              const choices = workflowAgentChoices(aiState, spec);
              const profile = !!spec.launchId?.startsWith('ai:profile:');
              return (
                <div key={n.id} className="flex items-center gap-2" data-testid="wf-run-agent" data-node-id={n.id}>
                  <span className="w-32 flex-none truncate text-ui text-fg">{title(n, catalog)}</span>
                  <select
                    aria-label="Agent"
                    className={`${inputSized} max-w-72`}
                    data-testid={`wf-run-agent-${n.id}`}
                    value={choiceValue(spec)}
                    onChange={(e) => {
                      const choice = choices.find((c) => c.value === e.target.value);
                      if (choice) set(withAgentChoice(spec, choice));
                    }}
                  >
                    <AgentOptions choices={choices} />
                  </select>
                  {profile ? (
                    <span className="min-w-0 flex-1 truncate text-small text-fg-muted">
                      The API profile sets the model.
                    </span>
                  ) : (
                    <ModelPicker
                      cli={spec.launch}
                      value={spec.model}
                      onChange={(model) => set({ ...spec, model })}
                      className="min-w-0 flex-1"
                    />
                  )}
                  {CLI_INFO[spec.launch].efforts.length > 0 && (
                    <select
                      aria-label="Effort"
                      className={inputSized}
                      value={spec.effort ?? ''}
                      onChange={(e) => set({ ...spec, effort: e.target.value || undefined })}
                    >
                      <option value="">default effort</option>
                      {CLI_INFO[spec.launch].efforts.map((x) => (
                        <option key={x} value={x}>
                          {x}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
          </section>
        )}
        {commands.length > 0 && (
          <section className="flex flex-col gap-1 text-small" data-testid="wf-run-commands">
            <span className="font-medium text-warning">
              Custom commands: these run in a terminal. Run only workflows you trust.
            </span>
            {commands.map(({ node, text }) => (
              <div key={node.id} className="flex min-w-0 gap-2">
                <span className="flex-none text-fg-muted">{title(node, catalog)}</span>
                <code className="min-w-0 font-mono break-all text-fg">{text}</code>
              </div>
            ))}
          </section>
        )}
        <section className="text-small text-fg-secondary">
          Workspace: the current checkout{project ? ` (${project.name})` : ''}. The run reviews and commits only its own
          changes; files that already had uncommitted changes are marked as overlapping.
        </section>
        {problems && problems.length > 0 && (
          <ul className="flex flex-col gap-0.5 text-small" data-testid="wf-run-problems">
            {problems.map((p, i) => (
              <li key={i} className={p.severity === 'error' ? 'text-danger' : 'text-warning'}>
                {p.message}
              </li>
            ))}
          </ul>
        )}
        {error && (
          <div className="text-small text-danger" data-testid="wf-run-error">
            {error}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
