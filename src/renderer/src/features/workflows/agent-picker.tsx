import { useEffect } from 'react';
import type { AiAgentsState } from '@shared/domain/ai-agents';
import { type WorkflowAgentChoice, workflowAgentChoices } from '@shared/workflows/agent-choices';
import type { AgentSpec } from '@shared/workflows/schema';
import { useAiAgentsStore } from '../ai-agents/ai-agents-store';

/** Settings → AI agents (loaded on first use and kept up to date), for the workflow agent pickers. */
export function useAiAgentsState(): AiAgentsState | null {
  const state = useAiAgentsStore((s) => s.state);
  useEffect(() => {
    void useAiAgentsStore.getState().ensure();
  }, []);
  return state;
}

/** The agents a node can run with (Settings → AI agents), the spec's current one included. */
export function useAgentChoices(current?: Pick<AgentSpec, 'launch' | 'launchId'>): WorkflowAgentChoice[] {
  const state = useAiAgentsState();
  return workflowAgentChoices(state, current);
}

/** The `<option>`s of a workflow agent picker. */
export function AgentOptions({ choices }: { choices: readonly WorkflowAgentChoice[] }) {
  return (
    <>
      {choices.map((c) => (
        <option key={c.value} value={c.value} data-kind={c.kind}>
          {c.label}
        </option>
      ))}
    </>
  );
}
