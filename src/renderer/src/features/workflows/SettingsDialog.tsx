import { Settings2 } from 'lucide-react';
import { useState } from 'react';
import { CLI_INFO } from '@shared/ensemble/clis';
import { choiceValue, withAgentChoice } from '@shared/workflows/agent-choices';
import type { AgentSpec, Workflow } from '@shared/workflows/schema';
import { Button } from '../../ui/Button';
import { AppDialog } from '../../ui/Dialog';
import { inputSized, ModelPicker } from '../ensemble/ui';
import { AgentOptions, useAgentChoices } from './agent-picker';

const num = (v: string): number | undefined => {
  const n = Number(v);
  return v.trim() && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Workflow settings: name, description, default agent, general instructions, run limits (ui.md §7). */
export function SettingsDialog({
  wf,
  readOnly,
  onApply,
  onClose,
}: {
  wf: Workflow;
  readOnly: boolean;
  onApply: (wf: Workflow) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Workflow>(wf);
  const set = (patch: Partial<Workflow>) => setDraft({ ...draft, ...patch });
  const setSettings = (patch: Partial<Workflow['settings']>) =>
    setDraft({ ...draft, settings: { ...draft.settings, ...patch } });
  const agent = draft.defaults.agent;
  const setAgent = (a: AgentSpec) => setDraft({ ...draft, defaults: { ...draft.defaults, agent: a } });
  const choices = useAgentChoices(agent);
  const profile = !!agent.launchId?.startsWith('ai:profile:');
  const label = 'w-44 flex-none text-ui text-fg-secondary';
  return (
    <AppDialog
      testId="wf-settings"
      title={`Workflow settings — ${wf.name}`}
      icon={<Settings2 size={16} className="text-fg-muted" />}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="min-w-0 flex-1 text-small text-fg-muted">
            {readOnly ? 'Built-in workflows are read-only: changes are saved into a copy.' : ''}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            data-testid="wf-settings-apply"
            disabled={!draft.name.trim()}
            onClick={() => {
              onApply({ ...draft, name: draft.name.trim() });
              onClose();
            }}
          >
            Apply
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex items-center gap-2">
          <span className={label}>Name</span>
          <input
            data-testid="wf-settings-name"
            className={`${inputSized} flex-1`}
            maxLength={80}
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        <label className="flex items-start gap-2">
          <span className={`${label} pt-1`}>Description</span>
          <textarea
            className="min-h-14 flex-1 resize-y rounded-control border border-line bg-input px-2 py-1 text-ui text-fg"
            maxLength={2000}
            value={draft.description}
            onChange={(e) => set({ description: e.target.value })}
          />
        </label>
        <div className="flex items-center gap-2">
          <span className={label}>Default agent</span>
          <select
            aria-label="Default agent"
            data-testid="wf-settings-agent"
            className={inputSized}
            value={choiceValue(agent)}
            onChange={(e) => {
              const choice = choices.find((c) => c.value === e.target.value);
              if (choice) setAgent(withAgentChoice(agent, choice));
            }}
          >
            <AgentOptions choices={choices} />
          </select>
          {profile ? (
            <span className="min-w-0 flex-1 truncate text-small text-fg-muted">The API profile sets the model.</span>
          ) : (
            <ModelPicker
              cli={agent.launch}
              value={agent.model}
              onChange={(model) => setAgent({ ...agent, model })}
              className="min-w-0 flex-1"
            />
          )}
          {CLI_INFO[agent.launch].efforts.length > 0 && (
            <select
              aria-label="Effort"
              className={inputSized}
              value={agent.effort ?? ''}
              onChange={(e) => setAgent({ ...agent, effort: e.target.value || undefined })}
            >
              <option value="">default effort</option>
              {CLI_INFO[agent.launch].efforts.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          )}
        </div>
        <label className="flex items-start gap-2">
          <span className={`${label} pt-1`}>Instructions for every agent</span>
          <textarea
            data-testid="wf-settings-instructions"
            className="min-h-28 flex-1 resize-y rounded-control border border-line bg-input px-2 py-1 font-mono text-small text-fg"
            placeholder="Markdown added to every agent's assignment (conventions, commands to run, things to avoid)…"
            value={draft.settings.instructions}
            onChange={(e) => setSettings({ instructions: e.target.value })}
          />
        </label>
        <label className="flex items-center gap-2">
          <span className={label}>Workspace</span>
          <select className={inputSized} value="current-checkout" disabled>
            <option value="current-checkout">Current checkout</option>
          </select>
          <span className="text-small text-fg-muted">Worktree runs come later.</span>
        </label>
        <label className="flex items-center gap-2">
          <span className={label}>Agents at the same time</span>
          <input
            type="number"
            min={1}
            max={8}
            className={`${inputSized} w-20`}
            value={draft.settings.maxConcurrentAgents}
            onChange={(e) =>
              setSettings({ maxConcurrentAgents: Math.min(8, Math.max(1, Number(e.target.value) || 1)) })
            }
          />
        </label>
        <label className="flex items-center gap-2">
          <span className={label}>Max cost (USD)</span>
          <input
            type="number"
            min={0}
            step={0.5}
            placeholder="no limit"
            className={`${inputSized} w-28`}
            value={draft.settings.maxCostUsd ?? ''}
            onChange={(e) => setSettings({ maxCostUsd: num(e.target.value) })}
          />
        </label>
        <label className="flex items-center gap-2">
          <span className={label}>Max duration (minutes)</span>
          <input
            type="number"
            min={0}
            placeholder="no limit"
            className={`${inputSized} w-28`}
            value={draft.settings.maxDurationMin ?? ''}
            onChange={(e) => setSettings({ maxDurationMin: num(e.target.value) })}
          />
        </label>
        <label className="flex items-center gap-2">
          <span className={label}>Keep the run&apos;s files</span>
          <select
            className={inputSized}
            value={draft.settings.keepFiles}
            onChange={(e) => setSettings({ keepFiles: e.target.value as Workflow['settings']['keepFiles'] })}
          >
            <option value="never">Never</option>
            <option value="on-failure">On failure</option>
            <option value="always">Always</option>
          </select>
        </label>
      </div>
    </AppDialog>
  );
}
