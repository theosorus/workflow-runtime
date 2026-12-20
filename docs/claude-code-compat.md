# Claude Code reference format

What the runtime must reproduce so that a Claude Code workflow script runs without modification (D2).

Sources, reread on 2026-12-15:

- Official doc https://code.claude.com/docs/en/workflows, copy of 2026-07-18: `../workflow-skill/dynamic-workflows/vendor/anthropic-dynamic-workflows.md`
- Description of the Workflow tool injected into Claude Code: `../workflow-skill/workflow-author/references/workflow-tool-spec.md`, and the version present in a Claude Code session of 2026-12-15
- Internals from the reverse engineering of Claude Code 2.1.187: `../workflow-skill/workflow-author/references/internals.md` (symbol names change with every version; only the semantics matter)

The format evolves from one version to the next. Before implementing a point, recheck it against the online doc.

## Script structure

- Pure JavaScript, no TypeScript. Top-level `await`.
- Starts with `export const meta = {...}`, a pure literal: no variable, call, spread or interpolation.
  - required: `name`, `description`
  - optional: `whenToUse`, `phases: [{ title, detail, model }]`. A phase's `model` is display only; it does not choose the model.
- The body has no access to the filesystem, the shell, the network, nor to `require`, `process` or `import()`. A script that contains `import()` fails before starting.
- `console.log` is redirected to `log()`.
- Agents do the work (reading, writing, commands); the script only coordinates.

## API

### agent(prompt, opts?)

Options: `label`, `phase`, `schema`, `model`, `effort`, `isolation`, `agentType`.

- Without `schema`: returns the agent's final text.
- With `schema` (JSON Schema, root `type: 'object'`, `required` included in `properties`): the agent must call a `StructuredOutput` tool. Validation happens at the tool call and the agent retries (5 failures at most). Returns the validated object. No structured output at the end: exception, not `null`. Invalid schema: exception.
- Returns `null` in two cases: the user skips the agent, or a terminal API error after retries.
- `model`: aliases `sonnet`, `opus`, `haiku`, `fable`. Without `model`: the session's model. No automatic routing.
- `effort`: `low`, `medium`, `high`, `xhigh`, `max`.
- `isolation`: `'worktree'` only. Fresh git worktree, deleted if it stayed unchanged; creation is serialized.
- `agentType`: custom subagent type.
- `stallMs` sets the delay before restarting a silent agent (official documentation verified on 2026-12-16). The core reproduces this behavior: same prompt, at most five restarts, tools and usage-limit waiting excluded from the delay (documentation verified on 2026-12-18). The documentation gives no default value; ours is 20 minutes. [Restarting silent agents](https://code.claude.com/docs/en/workflows#when-an-agent-stalls-and-restarts)

### pipeline(items, ...stages)

- Each item goes through all stages independently, with no barrier between stages.
- Stage signature: `(prevResult, originalItem, index)`. For the first stage, `prevResult` is the item.
- A stage that throws: the item becomes `null`, with a `pipeline[i] failed` log line. A stage that returns `null`: the item stops silently.
- Always returns an array of the same size and in the same order.

### parallel(thunks)

- Barrier: waits for all functions. Takes functions, not promises.
- A failure becomes `null` at its position; the call never rejects because of a single element.

### Other

- `phase(title)`, `log(message)`.
- `args`: the value passed at launch, as is (structured object, not a JSON string). `undefined` if absent.
- `budget`: `{ total, spent(), remaining() }`, see below.
- `workflow(nameOrRef, args?)`: runs another workflow as a sub-step. Only one level of nesting. Shares the parent's caps, agent counter and budget.

## Limits

- Local concurrency: up to 16 agents, fewer on a machine with few cores (internals: `clamp(cpus - 2, 2, 16)`). The Workflow tool description of a 2026-12-15 session announces 8. A third-party skill cites a variable `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` (1 to 256, v2.1.269+): not verified.
- 1,000 agents per run.
- 4,096 items per call to `parallel()` or `pipeline()`. Beyond that: error, no truncation.
- No user input during a run: only agents' permission requests can pause it. For a validation between two stages, use two separate workflows.

## Determinism

- `Date.now()`, `Math.random()`, `Date()` and `new Date()` with no argument throw an error. `new Date(ms)`, `new Date(str)`, `Date.parse` and `Date.UTC` work.
- Time and randomness go through `args`. Results are timestamped after the run.
- Claude Code also performs a static check before launch, for inline scripts.

## Resume

- Append-only journal: one `started` line, then one `result` line per launched agent.
- Chained cache key: `"v2:" + sha256(previous key, prompt, options)`, with the options `schema`, `model`, `effort`, `isolation`, `agentType`. `label` and `phase` are not part of the key.
- The "previous key" is that of the previous call **in the same lineage** (for example stage 1 of the same item in a pipeline), not that of the call launched just before. Measured on Claude Code 2.1.347 on 2026-12-15 (journal-chaining experiment, Q3). `internals.md` (2.1.187) described chaining in global launch order: the behavior changed between these versions.
- Measured consequence: an identical resume of a multi-stage pipeline comes entirely from the cache, regardless of the order in which the agents finished.
- Invalidation, according to the tool description: the first call that failed or no longer matches ("edited, added, removed, or in a different call order"), and all those that follow, run for real. Not measured. A call refused because of a usage limit is rerun without interrupting the reuse of the following ones.
- An agent running at the time of the stop is not saved.
- Claude Code limits resume to the current session.

## Budget

- `budget.total` comes from a user directive ("+500k"); `null` if absent.
- `spent()` only counts output tokens, on a pool shared by the main conversation and all workflows of the turn.
- Hard cap, checked when each agent is launched. An agent already launched runs to completion: the total can be exceeded.
- On overrun: `null` in `parallel()` and `pipeline()` (with a log line), exception on a standalone `agent()`.
- The "Large workflow" warning (more than 25 agents or more than 1.5 M projected tokens) is purely informational: it does not pause the run.

## Size directive

Official doc:

| Value | Instruction sent to Claude |
| --- | --- |
| `unrestricted` | none (default) |
| `small` | fewer than 5 agents |
| `medium` | fewer than 15 agents |
| `large` | fewer than 50 agents |

This is advice to the model that writes the script, not an enforced cap. The 1,000-agent cap still applies.

## Permissions

- Workflow agents run in `acceptEdits` mode and inherit the allowed tool list, regardless of the session's mode.
- In non-interactive mode (`claude -p`, Agent SDK): no approval request at launch; permission rules apply without confirmation.

## Saving and files

- `.claude/workflows/` (project, versioned) and `~/.claude/workflows/` (personal). Launched with `/<name>`. On a name conflict, the project wins.
- Plugins: `workflows/` folder at the plugin root, or `workflows` field of the manifest.
- A run writes under `~/.claude/projects/<project>/<session>/`: a summary `workflows/<runId>.json`, and in `subagents/workflows/<runId>/` the `journal.jsonl` journal and one transcript per agent.

## Differences from the initial notes

- Concurrency: not a constant of 16; it depends on cores, and the recent tool description announces 8.
- `medium` threshold: 15 in the doc, 10 in the notes (`open-questions.md`, Q10).
- Budget: Claude Code does have a hard cap, but in output tokens, at turn scale, with no granularity per workflow, phase or agent.
- Workflow agent prompt cache (5-minute TTL by default, `subagentPromptCacheTtl` setting for 1 hour) and staggered launch of the first agent to prime the cache: asserted during scoping, absent from local sources. Not verified.
