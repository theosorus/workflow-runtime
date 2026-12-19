import { WorkflowError, errorInfo, type Diagnostic } from '../errors.js';
import { currentLocale, isLanguage, isMessageOrigin, isMessageParams, localizeDescriptor, type Language } from '../i18n.js';
import type { AgentPermissions, CallPlan, CallPlanInput, Executor, ExecutorCapabilities } from './types.js';

export type PermissionGapKind = 'read-only' | 'tool-lists' | 'mcp';

export interface PermissionGap extends Diagnostic {
  kind: PermissionGapKind;
  tools?: string[];
}

export function localizeGap(
  gap: PermissionGap,
  locale: Language = currentLocale(),
  origin = gap.origin ?? 'harness',
): PermissionGap {
  return {
    ...gap,
    ...localizeDescriptor({
      code: gap.code ?? 'PERMISSION_GAP',
      message: gap.message,
      ...(gap.localizedMessage === undefined ? {} : { localizedMessage: gap.localizedMessage }),
      ...(gap.messageKey === undefined ? {} : { messageKey: gap.messageKey }),
      ...(gap.params === undefined ? {} : { params: gap.params }),
      ...(gap.origin === undefined ? {} : { origin: gap.origin }),
      ...(gap.locale === undefined ? {} : { locale: gap.locale }),
    }, locale, origin),
  };
}

/**
 * What the executor cannot enforce among the requested permissions (D6),
 * judged from its capabilities only. Gaps are reported, never silently
 * ignored; the agent still runs.
 */
export function permissionGaps(permissions: AgentPermissions, capabilities: ExecutorCapabilities): PermissionGap[] {
  const gaps: PermissionGap[] = [];
  if (permissions.mode === 'read-only' && !capabilities.enforceReadOnly) {
    gaps.push(localizeGap({
      kind: 'read-only',
      message: 'La lecture seule demandée ne peut pas être garantie. Le journal considère que cet agent peut écrire.',
      messageKey: 'permission.readOnly',
    }, currentLocale(), 'runtime'));
  }
  const tools = permissions.tools;
  // An empty allow list is a restriction too: it allows no tool.
  if (tools && (tools.allow !== undefined || (tools.deny?.length ?? 0) > 0) && !capabilities.toolLists) {
    gaps.push(localizeGap({
      kind: 'tool-lists',
      message: 'Ce moteur ne peut pas appliquer les listes d’outils autorisés ou interdits.',
      messageKey: 'permission.toolLists',
    }, currentLocale(), 'runtime'));
  }
  return gaps;
}

/**
 * Whether an agent may write, from the journal's point of view (D15), judged
 * from the capabilities only. An agent counts as read-only only when the
 * executor guarantees it.
 */
export function canWrite(permissions: AgentPermissions, capabilities: ExecutorCapabilities): boolean {
  return permissions.mode === 'write' || !capabilities.enforceReadOnly;
}

/**
 * Plan of one call: the executor's own plan() when it has one, otherwise
 * the capabilities. A call is read-only only when it asked for 'read-only'
 * and the executor guarantees it. An executor that refuses the call throws;
 * anything but a WorkflowError becomes a CAPABILITY error.
 */
export function planCall(executor: Executor, input: CallPlanInput): CallPlan {
  if (!executor.plan) {
    return {
      gaps: permissionGaps(input.permissions, executor.capabilities),
      readOnly: !canWrite(input.permissions, executor.capabilities),
    };
  }
  let plan: CallPlan;
  try {
    plan = executor.plan(input);
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError('CAPABILITY', `executor "${executor.id}" refused the call: ${errorInfo(error).message}`, { origin: 'harness' });
  }
  const gaps = Array.isArray(plan?.gaps) ? plan.gaps.filter(isGap).map((gap) => localizeGap(gap)) : [];
  return { gaps, readOnly: input.permissions.mode === 'read-only' && plan?.readOnly === true };
}

export function isGap(value: unknown): value is PermissionGap {
  const gap = value as PermissionGap | null;
  return gap !== null && typeof gap === 'object' &&
    (gap.kind === 'read-only' || gap.kind === 'tool-lists' || gap.kind === 'mcp') &&
    typeof gap.message === 'string' &&
    (gap.tools === undefined || (Array.isArray(gap.tools) && gap.tools.every((tool) => typeof tool === 'string'))) &&
    (gap.code === undefined || typeof gap.code === 'string') &&
    (gap.localizedMessage === undefined || typeof gap.localizedMessage === 'string') &&
    (gap.messageKey === undefined || typeof gap.messageKey === 'string') &&
    (gap.params === undefined || isMessageParams(gap.params)) &&
    (gap.origin === undefined || isMessageOrigin(gap.origin)) &&
    (gap.locale === undefined || isLanguage(gap.locale));
}
