import { describe, expect, it } from 'vitest';
import { AgentAccountSchema, type AiAgentsState, AiProfileSchema } from '../domain/ai-agents';
import { agentChoiceLabel, choiceValue, withAgentChoice, workflowAgentChoices } from './agent-choices';

const state = (over: Partial<AiAgentsState> = {}): AiAgentsState => ({
  detectedAt: 1,
  agents: [
    {
      id: 'claude',
      name: 'Claude Code',
      command: 'claude',
      category: 'agent',
      accounts: [{ label: 'me@example.com', method: 'oauth' }],
    },
    { id: 'codex', name: 'Codex CLI', command: 'codex', category: 'agent', accounts: [] },
    { id: 'kiro', name: 'Kiro CLI', command: 'kiro-cli', category: 'agent', accounts: [] },
    { id: 'ollama', name: 'Ollama', command: 'ollama', category: 'runtime', accounts: [], models: ['qwen3'] },
  ],
  profiles: [
    AiProfileSchema.parse({ id: 'p1', name: 'Claude Code · GLM', provider: 'glm', baseUrl: 'https://x', model: 'glm' }),
  ],
  hidden: [],
  keys: [],
  encrypted: true,
  accounts: [AgentAccountSchema.parse({ id: 'a1', agent: 'claude', name: 'Work', home: '/h/work', createdAt: 1 })],
  accountsInfo: {
    mainHomes: {},
    overridden: [],
    logins: { a1: [{ label: 'work@example.com', method: 'oauth' }] },
    notes: {},
  },
  removed: [],
  ...over,
});

describe('workflow agent choices', () => {
  it('lists the AI agents, added accounts and API profiles that workflows can drive', () => {
    const choices = workflowAgentChoices(state());
    expect(choices.map((c) => [c.value, c.label, c.launch, c.launchId])).toEqual([
      ['claude-code', 'Claude Code (me@example.com)', 'claude-code', undefined],
      ['codex', 'Codex CLI', 'codex', undefined],
      ['ai:account:a1', 'Claude Code · Work (work@example.com)', 'claude-code', 'ai:account:a1'],
      ['ai:profile:p1', expect.stringMatching(/^Claude Code · GLM \(/), 'claude-code', 'ai:profile:p1'],
    ]);
  });

  it('follows the "+" menu (hidden entries are left out) and falls back to the plain CLIs before detection', () => {
    expect(workflowAgentChoices(state({ hidden: ['ai:codex'] })).some((c) => c.value === 'codex')).toBe(false);
    expect(workflowAgentChoices(null).map((c) => c.value)).toEqual(['claude-code', 'codex', 'gemini-cli', 'opencode']);
  });

  it("always includes the spec's current choice, a removed account marked as missing", () => {
    const gone = workflowAgentChoices(state(), { launch: 'claude-code', launchId: 'ai:account:old' });
    expect(gone.at(-1)).toMatchObject({ value: 'ai:account:old', missing: true, kind: 'account' });
    const cli = workflowAgentChoices(state(), { launch: 'gemini-cli' });
    expect(cli.at(-1)).toMatchObject({ value: 'gemini-cli', label: 'Gemini CLI' });
    expect(agentChoiceLabel(state(), { launch: 'claude-code', launchId: 'ai:account:a1' })).toBe(
      'Claude Code · Work (work@example.com)',
    );
    expect(choiceValue({ launch: 'codex' })).toBe('codex');
  });

  it('keeps the model of the same CLI, drops it for another CLI or an API profile', () => {
    const [claude, codex, account, profile] = workflowAgentChoices(state());
    const spec = { launch: 'claude-code' as const, model: 'opus', effort: 'high', permissionMode: 'plan' as const };
    expect(withAgentChoice(spec, account!)).toEqual({ ...spec, launchId: 'ai:account:a1' });
    expect(withAgentChoice({ ...spec, launchId: 'ai:account:a1' }, claude!)).toEqual(spec);
    expect(withAgentChoice(spec, codex!)).toEqual({ launch: 'codex', permissionMode: 'plan' });
    expect(withAgentChoice(spec, profile!)).toEqual({
      launch: 'claude-code',
      launchId: 'ai:profile:p1',
      effort: 'high',
      permissionMode: 'plan',
    });
  });
});
