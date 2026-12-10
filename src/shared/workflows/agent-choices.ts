import { agentLaunchers } from '../domain/agent-launch';
import type { AiAgentsState } from '../domain/ai-agents';
import type { EnsembleCli } from '../domain/ensemble';
import { CLI_INFO } from '../ensemble/clis';
import type { AgentSpec } from './schema';

/** Settings → AI agents ids of the CLIs a workflow can drive. */
const CLI_OF_AGENT: Readonly<Record<string, Exclude<EnsembleCli, 'custom'>>> = {
  claude: 'claude-code',
  codex: 'codex',
  gemini: 'gemini-cli',
  opencode: 'opencode',
};

/** One entry of a workflow's agent picker: an AI agent, an added account or an API profile. */
export interface WorkflowAgentChoice {
  /** The picker's value: the CLI (its own sign-in) or the account's / profile's launch id. */
  value: string;
  /** "Claude Code (you@example.com)", "Claude Code · Work (work@example.com)". */
  label: string;
  launch: EnsembleCli;
  launchId?: string;
  kind: 'agent' | 'account' | 'profile';
  /** Chosen in the workflow, but no longer in Settings → AI agents. */
  missing?: boolean;
}

/** The picker value of an agent spec. */
export const choiceValue = (spec: Pick<AgentSpec, 'launch' | 'launchId'>): string => spec.launchId ?? spec.launch;

const plainChoice = (cli: EnsembleCli): WorkflowAgentChoice => ({
  value: cli,
  label: CLI_INFO[cli].displayName,
  launch: cli,
  kind: 'agent',
});

/**
 * The agents a workflow node can run with: the same list as the workspace's "+" menu (detected agents, added
 * accounts, API profiles), limited to the CLIs workflows drive. Before any agent is known (detection not run yet,
 * nothing found) the plain CLIs, so a workflow can still be set up. The spec's current choice is always included.
 */
export function workflowAgentChoices(
  state: AiAgentsState | null,
  current?: Pick<AgentSpec, 'launch' | 'launchId'>,
): WorkflowAgentChoice[] {
  const choices = agentLaunchers(state).flatMap((l): WorkflowAgentChoice[] => {
    const cli = CLI_OF_AGENT[l.agent];
    if (!cli) return [];
    const label = l.detail ? `${l.name} (${l.detail})` : l.name;
    return [
      l.kind === 'agent'
        ? { value: cli, label, launch: cli, kind: 'agent' }
        : { value: l.launchId, label, launch: cli, launchId: l.launchId, kind: l.kind },
    ];
  });
  const list = choices.length ? choices : Object.values(CLI_OF_AGENT).map((cli) => plainChoice(cli as EnsembleCli));
  if (current && current.launch !== 'custom' && !list.some((c) => c.value === choiceValue(current)))
    list.push(
      current.launchId
        ? {
            value: current.launchId,
            label: `${CLI_INFO[current.launch].displayName} · account or profile not found`,
            launch: current.launch,
            launchId: current.launchId,
            kind: current.launchId.startsWith('ai:profile:') ? 'profile' : 'account',
            missing: true,
          }
        : plainChoice(current.launch),
    );
  return list;
}

/** The label of a spec's agent ("Claude Code (you@example.com)"). */
export function agentChoiceLabel(state: AiAgentsState | null, spec: Pick<AgentSpec, 'launch' | 'launchId'>): string {
  if (spec.launch === 'custom') return CLI_INFO.custom.displayName;
  return workflowAgentChoices(state, spec).find((c) => c.value === choiceValue(spec))!.label;
}

/**
 * The spec after picking another agent: the same CLI keeps its model and effort; an API profile brings its own
 * model (Settings → AI agents), so a Claude model is not forced on its provider.
 */
export function withAgentChoice(spec: AgentSpec, choice: WorkflowAgentChoice): AgentSpec {
  const sameCli = choice.launch === spec.launch;
  return {
    launch: choice.launch,
    ...(choice.launchId ? { launchId: choice.launchId } : {}),
    ...(sameCli && spec.model && choice.kind !== 'profile' ? { model: spec.model } : {}),
    ...(sameCli && spec.effort ? { effort: spec.effort } : {}),
    ...(spec.permissionMode ? { permissionMode: spec.permissionMode } : {}),
    ...(sameCli && spec.extraArgs ? { extraArgs: spec.extraArgs } : {}),
  };
}
