import { WorkflowSchema, type Workflow } from './schema';
import bugfix from './builtin/bugfix.workflow.json';
import feature from './builtin/feature.workflow.json';
import research from './builtin/research.workflow.json';
import reviewFix from './builtin/review-fix.workflow.json';
import specOnly from './builtin/spec-only.workflow.json';

/**
 * The built-in workflows (copies of docs/planned-features/workflows/examples; a unit test keeps them equal).
 * Read-only in the library: editing one saves a user copy.
 */
export const BUILTIN_WORKFLOWS: Workflow[] = [feature, reviewFix, research, bugfix, specOnly].map((w) =>
  WorkflowSchema.parse(w),
);

export const builtinWorkflow = (id: string): Workflow | undefined => BUILTIN_WORKFLOWS.find((w) => w.id === id);
