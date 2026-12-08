// Phase 2.6 (Q14=B): per-agent model resolution.
//
// The model a member runs with is engine configuration, not the CLI's global
// default. Resolution is pure so the scheduler and the executors can use the
// same answer: request model > engine configuration > CLI default (unknown).
//
// Sources are recorded next to the model so task_status can distinguish "the
// operator asked for this model" from "the engine configured it" and from
// "nobody told us; the CLI profile decided".

export const MODEL_SOURCE = Object.freeze({
  TASK: 'task-request',
  ENGINE: 'engine-config',
  CLAUDE_SETTINGS: 'claude-settings',
  DSH_PROFILE: 'dsh-profile',
  REPORTED: 'reported',
  CLI_DEFAULT: 'cli-default'
});

export function normalizeModel(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 && text.length <= 200 ? text : null;
}

export function normalizeProvider(value) {
  return normalizeModel(value);
}

function providerFor(config, agent) {
  if (agent === 'claude') {
    return config.claudeEnv?.ANTHROPIC_BASE_URL ? 'gateway' : 'anthropic';
  }
  if (agent === 'dsh') return normalizeProvider(config.dshProvider);
  if (agent === 'agy') return 'google-antigravity';
  return null;
}

// Engine-configured model for one agent. `agentModels` is the canonical shape;
// the older single-agent fields are still honoured so an existing installation
// keeps working without a config rewrite.
export function resolveAgentModel(config, agent) {
  const perAgent = config.agentModels?.[agent] ?? null;
  const provider = normalizeProvider(perAgent?.provider) ?? providerFor(config, agent);

  if (agent === 'claude') {
    const configured = normalizeModel(perAgent?.model)
      ?? normalizeModel(config.claudeModel)
      ?? normalizeModel(config.claudeEnv?.ANTHROPIC_MODEL);
    if (configured) {
      const source = normalizeModel(perAgent?.source)
        ?? (normalizeModel(config.claudeModel) ? MODEL_SOURCE.ENGINE : MODEL_SOURCE.CLAUDE_SETTINGS);
      return { provider, model: configured, source };
    }
    return { provider, model: null, source: MODEL_SOURCE.CLI_DEFAULT };
  }

  if (agent === 'dsh') {
    const configured = normalizeModel(perAgent?.model) ?? normalizeModel(config.dshModel);
    if (configured) {
      const source = normalizeModel(perAgent?.source)
        ?? (normalizeModel(config.dshModel) ? MODEL_SOURCE.ENGINE : MODEL_SOURCE.DSH_PROFILE);
      return { provider, model: configured, source };
    }
    return { provider, model: null, source: MODEL_SOURCE.CLI_DEFAULT };
  }

  if (agent === 'agy') {
    const configured = normalizeModel(perAgent?.model) ?? normalizeModel(config.agyModel);
    if (configured) {
      const source = normalizeModel(perAgent?.source) ?? MODEL_SOURCE.ENGINE;
      return { provider, model: configured, source };
    }
    return { provider, model: null, source: MODEL_SOURCE.CLI_DEFAULT };
  }

  return { provider: null, model: null, source: MODEL_SOURCE.CLI_DEFAULT };
}

// A caller-supplied model (task_start/task_send) is the strongest signal.
export function resolveTaskModel(config, agent, requestedModel) {
  const requested = normalizeModel(requestedModel);
  const engine = resolveAgentModel(config, agent);
  if (requested) return { provider: engine.provider, model: requested, source: MODEL_SOURCE.TASK };
  return engine;
}