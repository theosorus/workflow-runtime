# Vision

## The idea

In Claude Code, a dynamic workflow is a JavaScript script that drives the loop, in place of the agent: it launches agents, runs them in parallel or in a pipeline, loops until convergence, and has other agents verify the results. It is relevant when the task exceeds what a single agent can hold in context, or when the same step has to run on many items.

The project takes this idea and opens it up:

- a local runtime, compatible with the Claude Code format at the start, that orchestrates harnesses of any kind (Claude Code, Codex, OpenCode to begin with);
- a Mac app to create, visually edit, launch and follow these workflows.

The real product is the runtime and its contracts (script format, interface with harnesses, event stream). The app is one client among others.

## Two repos

- `workflow-runtime` (this repo): most of the project, built first.
- `workflow-app`: the Mac app, built afterwards, which only goes through the public interface of the runtime.

Target shape (the details of the interface remain open, see `open-questions.md`):

```
scripts .js  ->  runtime (CLI + local API)  ->  harnesses (Claude Code, Codex, OpenCode)
                        |
                        v  event stream
                 Mac app, CLI, other clients
```

## What the runtime does

- Run scripts in the Claude Code format: `meta`, `agent`, `parallel`, `pipeline`, `phase`, `log`, `workflow`, `args`, `budget` (reference: `claude-code-compat.md`).
- Launch each agent on a harness: Claude Code, Codex or OpenCode.
- Configuration: allowed harnesses, allowed models per harness, API keys, custom endpoints (including local ones).
- Fine-grained permissions: an abstract layer translated to each harness, with the gaps reported.
- Fine-grained budget: at minimum a total cap per workflow.
- Size directives (`unrestricted`, `small`, `medium`, `large`) passed to the builder.
- Deterministic resume and replay of a run.
- Save workflows and find them again.
- Skills: configure particular skills for agents.
- Tools exposed to agents, notably MCP servers.
- The builder: a dedicated agent that writes workflows, with a skill that gives it complete know-how. Model of choice. The need is clarified from the start with checkboxes, including "ask me questions to clarify the need".

## What the app does (summary)

Graphical view of the agents, their interactions and loops; agent inspector editable on the fly (prompt, inputs, model, harness, tools); terminal or activity stream of each agent during a run; library of saved workflows. The details are in the `workflow-app` repo.

## Later

- Decision model: knowing whether a dynamic workflow is really relevant for a task.
- Workflow comparison.
- Judges exposed over MCP to evaluate workflows on precise criteria, for example for agentic loops that optimize a cost function.
- An own spec of the format, beyond Claude Code compatibility.

## Reference use cases

Taken from the Claude Code docs. They will serve as first tests.

- Audit many files for the same problem: one agent per file, then verification of the conclusions. "audit every route handler under src/routes/ for missing authentication checks, and adversarially verify each finding before reporting it"
- Fix until a check passes: verifier, fix, and start again until success or no progress. "run tsc --noEmit and keep fixing the reported errors until the type check passes or two rounds in a row make no progress"
- Migrate many files in parallel, each in an isolated copy, then verify each result. "migrate every component under src/components/ from JavaScript to TypeScript, working on each file in its own isolated copy"
- Review each changed file and write a summary: one reviewer per file, then an agent that ranks and deduplicates. "review every file changed in this PR for correctness issues, then merge the per-file findings into one ranked summary"
- Research a topic across many sources, then synthesize. "research how our three competitors handle rate limiting: read their public docs and recent changelog entries in parallel, then compare the approaches"
- Search in rounds until the list stops growing. "find flaky tests in this repo: run the suite repeatedly, record which tests fail intermittently, and stop once two rounds in a row find nothing new"

Minimal script example:

```js
export const meta = {
  name: 'audit-routes',
  description: 'Audit every route handler for missing auth checks',
}

const found = await agent('List every .ts file under src/routes/.', {
  schema: { type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } },
})

const audits = await pipeline(found.files, file =>
  agent(`Audit ${file} for missing authentication checks.`, { label: file }),
)

return audits.filter(Boolean)
```

## Vocabulary

- Dynamic workflow (DW): JS script that orchestrates agents.
- Run: one execution of a workflow.
- Harness: the agentic tool that runs an agent (tool loop, file editing, shell): Claude Code, Codex, OpenCode.
- Adapter (or executor): the layer of the runtime that talks to a harness.
- Journal: the trace of the agent results of a run, used for resume.
- Builder: the agent that writes workflows.
- Size directive: the target number of agents, given to the builder.
