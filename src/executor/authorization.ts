import { WorkflowError } from '../errors.js';

/**
 * Which executors and models a run may use (D5). Configured by the user,
 * never by the script.
 */
export interface PermissionsConfig {
  executors: Record<string, ExecutorAuthorization>;
}

export interface ExecutorAuthorization {
  enabled: boolean;
  models: '*' | string[];
  /**
   * Model used when an agent does not set `model` while `models` is a list.
   * Without it, such an agent is refused: the harness default model is not
   * known to be in the list.
   */
  defaultModel?: string;
}

export interface Authorizer {
  /** Throws NOT_AUTHORIZED. Returns the model to pass to the executor. */
  authorize(executorId: string, model: string | undefined): string | undefined;
  /** Explicit policy to pass along to the harness. Undefined means any model may run. */
  allowedModels(executorId: string): readonly string[] | undefined;
}

export function validatePermissionsConfig(config: unknown): PermissionsConfig {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw invalid('permissionsConfig must be an object { executors: { [id]: { enabled, models } } }');
  }
  const executors = (config as { executors?: unknown }).executors;
  if (executors === null || typeof executors !== 'object' || Array.isArray(executors)) {
    throw invalid('permissionsConfig.executors must be an object');
  }
  const out: Record<string, ExecutorAuthorization> = Object.create(null);
  for (const [id, raw] of Object.entries(executors as Record<string, unknown>)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalid(`permissionsConfig.executors.${id} must be an object`);
    }
    const entry = raw as { enabled?: unknown; models?: unknown; defaultModel?: unknown };
    if (typeof entry.enabled !== 'boolean') {
      throw invalid(`permissionsConfig.executors.${id}.enabled must be a boolean`);
    }
    const models = entry.models;
    if (models !== '*' && !(Array.isArray(models) && models.every((m) => typeof m === 'string' && m !== ''))) {
      throw invalid(`permissionsConfig.executors.${id}.models must be '*' or an array of model names`);
    }
    if (entry.defaultModel !== undefined) {
      if (typeof entry.defaultModel !== 'string' || entry.defaultModel === '') {
        throw invalid(`permissionsConfig.executors.${id}.defaultModel must be a non-empty string`);
      }
      if (models !== '*' && !(models as string[]).includes(entry.defaultModel)) {
        throw invalid(`permissionsConfig.executors.${id}.defaultModel is not in its models list`);
      }
    }
    out[id] = {
      enabled: entry.enabled,
      models: models === '*' ? '*' : [...(models as string[])],
      ...(entry.defaultModel === undefined ? {} : { defaultModel: entry.defaultModel }),
    };
  }
  return { executors: out };
}

/**
 * Without a configuration, every registered executor and every model is
 * allowed: there is nothing to escape from. With one, an executor missing
 * from it is refused.
 */
export function createAuthorizer(config: PermissionsConfig | undefined): Authorizer {
  if (config === undefined) {
    return { authorize: (_executorId, model) => model, allowedModels: () => undefined };
  }
  const get = (id: string) => Object.hasOwn(config.executors, id) ? config.executors[id] : undefined;
  return {
    authorize(executorId, model) {
      const entry = get(executorId);
      if (!entry || !entry.enabled) {
        throw new WorkflowError('NOT_AUTHORIZED', `executor "${executorId}" is not enabled in the permissions configuration`);
      }
      if (entry.models === '*') return model ?? entry.defaultModel;
      if (model === undefined) {
        if (entry.defaultModel !== undefined) return entry.defaultModel;
        throw new WorkflowError(
          'NOT_AUTHORIZED',
          `executor "${executorId}" only allows models [${entry.models.join(', ')}]; set agent({ model }) or a defaultModel in the permissions configuration`,
        );
      }
      if (!entry.models.includes(model)) {
        throw new WorkflowError(
          'NOT_AUTHORIZED',
          `model "${model}" is not allowed on executor "${executorId}" (allowed: ${entry.models.join(', ')})`,
        );
      }
      return model;
    },
    allowedModels(executorId) {
      const models = get(executorId)?.models;
      return Array.isArray(models) ? [...models] : undefined;
    },
  };
}

function invalid(message: string): WorkflowError {
  return new WorkflowError('INVALID_RUN_OPTIONS', message);
}
