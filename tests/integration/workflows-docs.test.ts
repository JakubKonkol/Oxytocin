import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOWS } from '@shared/workflows/builtin-workflows';
import { BUILTIN_SKILLS } from '@shared/workflows/skills';

/** The docs of the Workflows plan are the source of truth for the built-in skills and workflows. */
const docs = join(__dirname, '../../docs/planned-features/workflows');
const builtin = join(__dirname, '../../src/shared/workflows/builtin');

describe('Workflows built-ins match the docs', () => {
  it('the built-in skills match the docs (the docs are the source of truth)', () => {
    for (const [id, text] of Object.entries(BUILTIN_SKILLS))
      expect(text, id).toBe(readFileSync(join(docs, 'skills', `${id}.md`), 'utf8'));
  });

  it('the built-in workflows match the examples in the docs', () => {
    for (const wf of BUILTIN_WORKFLOWS) {
      const example = JSON.parse(readFileSync(join(docs, 'examples', `${wf.id}.workflow.json`), 'utf8')) as unknown;
      expect(JSON.parse(readFileSync(join(builtin, `${wf.id}.workflow.json`), 'utf8'))).toEqual(example);
    }
  });
});
