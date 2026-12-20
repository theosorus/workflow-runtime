<div align="center">

# workflow-runtime

**Run JavaScript workflows of AI agents on Claude Code, Codex and OpenCode.**
One script, any harness, a journal you can resume.

![Node 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)
![CLI](https://img.shields.io/badge/CLI-dw-111)
![Harnesses](https://img.shields.io/badge/harnesses-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20OpenCode-6e56cf)

<br>

<img src="docs/images/why.svg" alt="Before: in Claude Code a script owns the control flow, in Codex and OpenCode the model drives delegation. With workflow-runtime, one script drives all three." width="1000">

</div>

## Why this exists

Claude Code's dynamic workflows showed how far a script that drives agents can go: many agents in parallel, loops that run until a check passes, results verified by other agents. On large tasks it works far better than a single agent.

The other harnesses can be driven from code (the Codex SDK and `codex exec`, the OpenCode SDK and server) and can delegate to subagents. But the model decides when and how to delegate. We found no equivalent of a script that owns the control flow, with deterministic loops, a journal and resume.

**workflow-runtime brings that model to every harness, and lets them work together.** The script is Claude Code's format. Each agent picks the harness that suits its job: one plans, another builds, a third tests.

## Architecture

<img src="docs/images/architecture.svg" alt="Figure 1. System architecture: a script in an isolated realm, the host runtime modules, the harness processes, and the clients." width="1000">

The script runs in an isolated `node:vm` realm and reaches the host through a single narrow bridge. Everything stateful (scheduling, journal, permissions, events) lives on the host side and is written once for all harnesses.

## Design notes

**Nothing starts before it is durable.** The journal records an agent's `started` line and syncs it to disk before the agent can have any effect. Authorization and permission planning fail early, before the journal is touched.

<img src="docs/images/call-path.svg" alt="Figure 2. Anatomy of an agent() call, from the bridge to the recorded result." width="1000">

**Resume reuses only what it can trust.** Identity is structural (`path | hash # occurrence`), never timing. When a writer must rerun, every result that may have observed its effects reruns with it. The rule is called D15 in the design documents.

<img src="docs/images/resume.svg" alt="Figure 3. Resume and the D15 reuse rule: a timeline, the append-only journal, and four notes." width="1000">

**One permission policy, honest translation.** The script states intent once. Each adapter maps it to what its harness can enforce and emits a `permission.gap` event for the rest. The agent still runs, and the journal treats it cautiously.

<img src="docs/images/permissions.svg" alt="Figure 4. One permission policy and its translation for Claude Code, Codex and OpenCode." width="1000">

The reasoning behind each figure is in [`docs/architecture.md`](docs/architecture.md) and [`docs/harnesses.md`](docs/harnesses.md), written in French.

## Quick start

Requires Node 22 or later. To work on the repository itself, use Node 22.12 or later, Node 24, or Node 26 and above.

```sh
npm ci
npm run build
npm link            # exposes the `dw` command, optional
dw demo             # a simulated workflow, end to end, no provider needed
```

Without `npm link`, use `node dist/cli.js` in place of `dw`.

### Your first workflow

```sh
dw init                      # writes workflow.js
dw check workflow.js         # validates it without running anything
dw run workflow.js --simulate   # fake answers: no provider, no cost, no write
dw run workflow.js --executor claude-code
```

A workflow is plain JavaScript:

```js
export const meta = {
  name: "signup-revamp",
  description: "Claude Code plans, Codex builds, OpenCode tests, Claude Code reviews.",
  phases: [{ title: "Plan" }, { title: "Build" }, { title: "Review" }],
};

phase("Plan");
const plan = await agent("Read the current signup flow and propose independent steps.", {
  label: "Plan the new flow",
  dw: { executor: "claude-code", permissions: { mode: "read-only" } },
});

phase("Build");
const parts = await parallel([
  () => agent("Build the form. " + plan, { label: "Form and validation", dw: { executor: "codex" } }),
  () => agent("Build the API calls. " + plan, { label: "Network and errors", dw: { executor: "codex" } }),
  () => agent("Write end-to-end tests. " + plan, { label: "End-to-end tests", dw: { executor: "opencode" } }),
]);

phase("Review");
let review = await agent("Review every change.", { label: "Review the changes", dw: { executor: "claude-code" } });
for (let round = 0; round < 2 && review; round++) {
  review = await agent("Fix the findings. " + review, { label: "Fix the findings", dw: { executor: "codex" } });
}

return { plan, parts, review };
```

Run in simulation, a script of this shape prints:

<img src="docs/images/run-simulated.png" alt="dw run executing a three-phase workflow in simulation" width="760">

## The Studio

Run `dw` with no argument in an interactive terminal to open the full-screen Studio, with mouse and keyboard. `dw studio [folder]` picks the project to show.

<table>
  <tr>
    <td width="50%"><img src="docs/images/studio-workflows.png" alt="The Studio Workflows tab listing the scripts found in a project"></td>
    <td width="50%"><img src="docs/images/studio-prepare.png" alt="The Studio Prepare run form with harness, folder, arguments, budget and concurrency"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>Workflows</b>: scripts detected in the project</sub></td>
    <td align="center"><sub><b>Prepare run</b>: harness, model, folder, arguments, budget</sub></td>
  </tr>
</table>

The Run tab shows agents, activity, usage and result, with a **Stop** control. **History** lists journaled runs and resumes any of them.

<img src="docs/images/studio-history.png" alt="The Studio History tab with saved executions and the calls of the selected run" width="760">

## Commands

| Command | What it does |
| --- | --- |
| `dw studio [folder]` | Open the full-screen Studio |
| `dw demo` | Explore a simulated workflow end to end |
| `dw init [file]` | Create a starter script, `workflow.js` by default |
| `dw check <file>` | Validate a script and read its metadata |
| `dw graph <file>` | Read the static structure of a script without running it |
| `dw builder --request <json\|@file> --executor <id>` | Chat with the Builder, which proposes workflows |
| `dw models --executor <id>` | List a harness's models without starting an agent |
| `dw run <file>` | Run and follow a workflow |
| `dw runs` | Find journaled runs |
| `dw inspect <runId>` | Read generations, agents and results |
| `dw resume <runId> <file>` | Rerun with the journal, reusing valid answers |

Output is human-readable in a terminal and JSON when redirected. `--format ndjson` (or `--events`) streams one event per line for clients. The interface speaks French or English: `dw --lang en`, or `DW_LANG=en`.

```sh
dw run workflow.js --executor opencode --model opencode/big-pickle
dw runs --limit 10
dw resume wf_xxxxxxxxxxxx workflow.js
```

The full reference, covering the Builder protocol, permissions policies, resume rules, the event stream and the graph format, is in [docs/cli-reference.md](docs/cli-reference.md).

## Harnesses

| Harness | `--executor` | Notes |
| --- | --- | --- |
| Claude Code | `claude-code` | Models are discovered through the Claude Code SDK |
| Codex | `codex` | Needs `codex` on the `PATH`, with your account or provider configured in Codex |
| OpenCode | `opencode` | Models are named `provider/model` |

What to check on each one is in [docs/harnesses.md](docs/harnesses.md) and [docs/harness-profiles.md](docs/harness-profiles.md), both in French.

## Develop

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm pack` builds the local package. The `prepack` step generates the `dw` executable and the API files in `dist/`.

A run journal contains the instructions and results of your agents. It lives in `.dw/runs`, which Git ignores here. Pick a private folder with `--journal-dir` if your workflow touches sensitive data.

## Documentation

The design documents are written in French.

| | |
| --- | --- |
| [CLI reference](docs/cli-reference.md) | Every command and option, in English |
| [`docs/vision.md`](docs/vision.md) | The project as a whole and the runtime's scope |
| [`docs/architecture.md`](docs/architecture.md) | Modules, the path of an agent call, known gaps with Claude Code |
| [`docs/claude-code-compat.md`](docs/claude-code-compat.md) | The reference Claude Code format: API, limits, resume, budget |
| [`docs/decisions.md`](docs/decisions.md) | What is decided |
| [`docs/open-questions.md`](docs/open-questions.md) | What is still open |
| [`docs/i18n.md`](docs/i18n.md) | Languages, localized descriptors, client integration |
| [`docs/prior-art/`](docs/prior-art) | Analyses of existing projects |

The `research/` folder holds reproducible experiments that settled open questions. It is not runtime code.

The graphical client lives in its own repository: [`workflow-app`](../workflow-app).
