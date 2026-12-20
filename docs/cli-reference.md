# CLI reference

Everything the `dw` command does, in the order you meet it. For a first tour, start with the [README](../README.md).

Without `npm link`, replace `dw` with `node dist/cli.js` from the repository.

- [Studio](#studio)
- [Create and test a workflow](#create-and-test-a-workflow)
- [Simulate](#simulate)
- [Talk to the Builder](#talk-to-the-builder)
- [Discover a harness's models](#discover-a-harnesss-models)
- [Run with a harness](#run-with-a-harness)
- [Find and resume a run](#find-and-resume-a-run)
- [Follow a run and embed it in an application](#follow-a-run-and-embed-it-in-an-application)
- [Choose the interface language](#choose-the-interface-language)
- [Read the graph before a launch](#read-the-graph-before-a-launch)
- [Interpret the result](#interpret-the-result)

## Studio

Run `dw` with no argument in an interactive terminal to open the full-screen **Studio**. `dw studio [folder]` picks the project to show.

- **Workflows** lets you click a detected script, open one by path or create one. **Demo** runs a fake workflow in a temporary folder. `dw demo` offers the same journey in line mode.
- **Prepare run** opens a form with the harness, the model, the working folder, the JSON arguments, the output budget and the concurrency. The form selects simulation by default. The **Launch real run** button appears once you choose a real harness.
- **Run** shows the agents, the activity, the usage and the result. Click **Stop** or press Ctrl+C to request a stop, then **Journal** to open its history.
- **History** lists the journaled runs and lets you click **Resume**. A launch's parameters are reused as long as the Studio stays open. After reopening, enter the original script and parameters in the form again.

The Studio uses xterm SGR mouse tracking. Tab and Enter move through and activate controls, the arrows move through lists and the wheel scrolls panes. Use `dw studio --no-mouse` for a keyboard-only session. Line commands stay available in a terminal without full screen. [xterm control sequences](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html)

## Create and test a workflow

```sh
dw init
dw check workflow.js
dw run workflow.js --args '{"focus":"Prepare a new contributor"}'
```

`dw init [script]` creates a starter file, `workflow.js` by default. If the file exists, the command leaves it alone. `dw check` validates the script without running it. Until you choose a harness, `dw run` uses the fake executor.

## Simulate

```sh
dw run workflow.js --simulate --events --journal-dir .dw/runs
dw resume wf_xxxxxxxxxxxx workflow.js --simulate
```

`--simulate` runs the script's path with fake answers, including for steps that declare their own harness or model. Structured outputs are examples generated from the schema. Profiles, skills and MCP servers are ignored, no worktree is created and calls cannot write. Pass ordinary inputs with `--args` or `--cwd` and let the simulator use the script's own harness declarations.

The result, the run events and the journal carry `simulated: true`. Calls report `executor: "fake"` and keep the declared harness in `requestedExecutor` when it differs. Resume a simulation with `--simulate`. To run a workflow for real after a simulation, start a new run.

## Talk to the Builder

```sh
dw builder --request '{"messages":[{"role":"user","content":"Prepare a getting-started checklist."}],"size":"small","clarify":true}' \
  --executor fake --format json
```

Each turn receives `messages`, `size` and `clarify`. Every message has a `role` (`user` or `assistant`) and a `content`. End with a user message. The advised size is `unrestricted`, `small`, `medium` or `large`. You can provide the draft in `script` and a list of constraints in `constraints`.

With `clarify: true`, the first turn asks for details. The response may contain `questions`, a list of one to three `{ prompt, choices }` entries, each with two to four answers. Display them as buttons and leave room for free text. On the next turn, send back the conversation, the assistant's introduction, the questions and the answers in the message text. The simulator keeps the original request along with the clarifications.

`allowedHarnesses` imposes the workflow's harnesses from outside the conversation, for example from buttons: `["opencode"]`. The Builder receives the rule. On output, every agent must write `dw.executor` with one of them, otherwise the Builder has the script corrected. A script that keeps an excluded harness is never returned, and `issues` carries the `HARNESS_NOT_ALLOWED` code.

The `harnesses` field describes the harnesses available to run the workflow, for example `[{"id":"codex","models":["gpt-…"],"defaultModel":"gpt-…"},{"id":"claude-code"}]`. When the user names a harness for the whole workflow or for a role, the Builder writes it in `dw.executor` for the agents concerned. That choice wins over the Builder's own harness. The `model` field only appears in the script when the user names a model. The simulator also recognizes the named harnesses and proposes one agent for each.

With `readOnly: true`, the Builder asks for `dw.permissions.mode: "read-only"` on the script's agents. The simulator adds it to its example. For a turn with a real model, the Builder also fills in `dw.executor` with its own harness when the script makes no explicit choice. Check the proposal and apply the workflow's policy at launch too. Effective limits stay specific to each harness.

The `version: 1` response contains `message` and `usage`. A clarification turn returns no script. When a proposal passes the static check, `script` holds the complete JavaScript. If the script is refused or asks for a model missing from `harnesses`, the Builder has the model fix it, at most twice, and `usage` accumulates those attempts. `issues` holds the diagnostics that remain. A script the runtime can load comes with its diagnostics, a refused script is omitted. `warnings` lists the permission gaps of the writing harness, `model` the model that answered when the harness reports it. The `error` field describes a failed turn. Running the created workflow goes through `dw run`.

With `--format ndjson`, the turn emits a `builder.start` line, `builder.activity` lines (`attempt`, `activity`) and `builder.repair` lines (`attempt`, `issues`) before each correction, then a single final `builder.result` line with the response fields or `error`. Every line carries `version: 1`.

With `--cwd <folder>`, the Builder works on that project like an agent opened in the folder. Each turn receives an overview prepared by `dw`: the tree without Git-ignored files or dependencies, instruction files (`AGENTS.md`, `CLAUDE.md`, README), manifest commands and Git state. The Builder designs the workflow without doing its job: it does not read the code, and `glob` only serves to explore the structure. Reading and diagnosing are left to the workflow's agents. Claude Code and OpenCode enforce this restriction. Codex cannot restrict its tools one by one: for it, the restriction goes through the instructions and the gap is reported. The content of secret files (`.env`, keys) is never read for the overview. Explorations show up in the `builder.activity` lines. Without `--cwd`, the Builder has no tools.

For a real turn, select the harness with `--executor` and optionally its model with `--model`. Without a model, the harness uses its default setting. `--permissions` applies the launch's model authorization. You can pass a saved request from a file with `--request @conversation.json`.

## Discover a harness's models

```sh
dw models --executor claude-code --format json
dw models --executor codex --format json
dw models --executor opencode --format json
```

`dw models` returns the catalogue without running any inference. The JSON response contains `version: 1`, `executor` and `models`. Use an entry's exact `id` as the model, notably `provider/model` for OpenCode. An entry may also contain `name`, `provider`, `description` or `isDefault`. On failure, the response contains `error`. `--timeout-ms` sets the discovery timeout.

The command uses the Claude Code SDK, the Codex App Server catalogue or the OpenCode CLI. With an explicit endpoint, it uses an Anthropic or OpenAI-compatible list route on that provider. Some inference endpoints do not provide a catalogue. Discovery reuses the `DW_HARNESS_CONFIG` profile and the workflow's authorizations stay defined by `--permissions`. [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#list-models-modellist) · [OpenCode CLI](https://opencode.ai/v1/docs/cli#models)

## Run with a harness

Select a harness with `--executor`. If you pass several, the first is the default harness. The `--model` shortcut works with a single explicit `--executor`, among `claude-code`, `codex` and `opencode`. Use `--permissions` instead of `--model` to configure several harnesses or several allowed models. This option accepts JSON or `@file`.

```sh
dw run workflow.js --executor claude-code
dw run workflow.js --executor codex
dw run workflow.js --executor opencode --model opencode/big-pickle
dw run workflow.js --executor opencode \
  --permissions '{"executors":{"opencode":{"enabled":true,"models":["opencode/big-pickle"],"defaultModel":"opencode/big-pickle"}}}'
```

For Codex, install `codex` on the `PATH` and configure your account or provider in Codex. The TypeScript API exposes `CodexExecutor` with the `executable` and `env` options. [How the Codex adapter works](harnesses.md#codex)

Inside a script, each agent can choose its harness with `dw.executor`. `dw.harness` is accepted as an alias.

```js
const audit = await agent("Audit the README.", { label: "Audit", dw: { executor: "codex", permissions: { mode: "read-only" } } });
return await agent("Review this audit: " + audit, { label: "Review", dw: { executor: "claude-code" } });
```

`dw check`, `dw graph` and `dw run` refuse an invalid literal `dw` option before launching any agent, with the line and a suggestion. In a `--permissions` policy, `"models": "*"` without `defaultModel` lets each harness pick its default model.

## Find and resume a run

```sh
dw runs --limit 10
dw inspect wf_xxxxxxxxxxxx
dw inspect wf_xxxxxxxxxxxx --results
dw resume wf_xxxxxxxxxxxx workflow.js
```

In human format, `dw run` records the run in `.dw/runs/<runId>/journal.jsonl`. Pass `--journal-dir <folder>` to choose another location. `dw runs`, `dw inspect` and `dw resume` also default to `.dw/runs`. `dw inspect` rereads the journal's generations and calls. `--results` adds the results of successful calls.

In JSON, a failed run carries `failure` (`code`, `message`, `line`) in `dw runs` and in the relevant generation of `dw inspect`. `dw runs` adds `executors`, the requested or used harnesses, as well as `durationMs` and `usage` for the last generation. The `error` field of `dw runs` stays reserved for unreadable journals. Journals written before December 17, 2026 contain neither `failure` nor `durationMs`.

In JSON, `replayEntries[].permissionGaps` keeps the permission limits reported during a call. Each entry contains `kind`, `message` and sometimes `tools`. Resuming a cached result restores them on the `agent.cached` event in `originalPermissionGaps`. They describe the original call. Resuming engages no tool and no extra cost for that call. Some older journals lack these fields.

`dw resume` reruns the script under the same identifier and applies the D15 invalidation rules. To resume identically, reuse the launch's working folder, arguments, harness and model. If you used a custom journal, pass its path to the follow-up commands again. [Journal and resume](architecture.md#journal-et-reprise)

Resume compares the canonical folder and its Git revision with the state left by the previous run: a commit made by its agents keeps the cache, a commit made afterwards discards it. Use `--resume-context <id>` to version a harness profile or a set of inputs that changes without a new Git commit. After an unconfirmed stop, inspect the run's effects before using `--acknowledge-unconfirmed`.

None of the three harnesses guarantees read-only, because a hook or an extension can still write. As a precaution, resume therefore also reruns the agents that ran at the same time as an agent to redo. `--trust-read-only` trusts the `read-only` mode requested by the script and keeps their answers. Only failed or modified agents, and those that use their answer, start again.

To consult or resume a run with the older syntax, you can also use `dw run workflow.js --journal-dir .dw/runs --resume wf_xxxxxxxxxxxx`. In JSON or NDJSON, give the journal explicitly with that syntax. To run a script in human mode without a journal, pass `--no-journal`.

## Follow a run and embed it in an application

The CLI chooses a human view if stdout is a terminal and JSON if stdout is redirected. `run`, `resume` and `demo` accept `--format human|json|ndjson`. The `init`, `check`, `runs` and `inspect` commands accept `human` or `json`. `--no-color`, the presence of `NO_COLOR` or `TERM=dumb` disable colors.

| Format | Output of `dw run` |
| --- | --- |
| `human` | Progress on stderr, then summary and result on stdout |
| `json` or `--json` | One final JSON object |
| `ndjson` or `--events` | One JSON object per line, then a `run.result` record |

```sh
dw run workflow.js --format json
dw run workflow.js --executor opencode --permissions @permissions.json \
  --cwd /path/to/project --journal-dir .dw/runs --format ndjson \
  --budget 5000 --concurrency 2 --timeout-ms 900000 --fail-on-agent-error
```

To record a new run in machine format, use `dw run` with `--journal-dir <folder>`.

`--budget <tokens>` sets the output-token threshold beyond which the runtime stops launching new attempts. Agents already running can push past it. `--cwd` sets the agents' working directory. `--timeout-ms` bounds the run's duration; there is no default limit, as in Claude Code. An agent that produces nothing for 20 minutes, outside its own tools and usage-limit waits, restarts from the same prompt, at most five times. `--stall-ms` changes that delay for the run, `agent({ stallMs })` for one call.

In NDJSON, every line carries `version: 1`. The `(executionId, seq)` pair orders events within an execution. A resume keeps the `runId` and gets a new `executionId`. A call's events carry `call.node`, the identifier of the matching node in `dw graph`, when the call comes directly from the main script. The final `run.result` line contains the result or the error, the run status and the CLI exit code. Diagnostics stay on stderr.

The client must read stdout during the run. If the queue of undelivered events exceeds 1 MiB, the CLI requests a stop and reports `EVENT_OUTPUT_FAILED` on the stream where it can still write.

If a script error has an identifiable position, `error.issues[]` contains `line` (first line is 1) and `column` (first column is 0) in the JSON or in `run.result`. A client must be able to display the message alone when the position is unknown.

## Choose the interface language

Help, errors, human views, the terminal Studio, history, the graph, the demo and the simulated Builder are available in French and English. French is the default.

```sh
dw --lang en --help
DW_LANG=en dw runs
dw run workflow.js --lang fr --simulate
```

`--lang fr|en` is common to every command. Priority is **flag > `DW_LANG` > fr**. Any other value produces `INVALID_LANGUAGE` and exit code 2. The API accepts `locale: 'fr' | 'en'` in `RunWorkflowOptions` and the equivalent exposed options.

Diagnostics keep `message` and optionally add `localizedMessage`, `messageKey`, `params`, `origin` and `locale`. Older journals stay readable; `runs` and `inspect` re-render new descriptors in the requested language. The language changes neither hashes nor call reuse. `DW_LANG` is not forwarded to harnesses. The full contract and the app integration are documented in [i18n.md](i18n.md) (in French).

## Read the graph before a launch

`dw graph workflow.js --json` analyzes the script without running it. The `version: 1` response describes `meta`, the `nodes` and their `children`. Indirect calls, conditions and iteration counts become precise during the run.

- The optional `detail` field helps explain a condition or a loop. For `parallel(items.map(item => () => agent(...)))`, one branch stands for the pattern repeated at run time.
- `agent.executor` gives the canonical harness identifier. `agent.model`, `agent.effort`, `agent.isolation` and `agent.access` (`read-only` or `write`) echo the literal settings. `agent.objects.dw.fields.executor` points to the value to edit, even if the script uses `dw.harness`.
- `agent.prompt` and `agent.options` give UTF-16 ranges in the script, with an inclusive `start` and an exclusive `end`. `agent.options.insert` marks where a second argument can be created.
- An agent's `title` is its `label`. When computed, variables appear in braces, for example `Audit {file}`.
- `agent.promptPreview` lays out the pieces of a computed prompt in reading order. A `{ text }` piece is text. A `{ start, end }` range is an expression to display from the source. This covers interpolated strings, concatenations and some literal arrays joined with `join`. Keep a computed prompt read-only in a form and offer to edit the code directly.
- `inputs` contains `{ name, defaultValue }` pairs when every access to the arguments provides a simple, consistent value, for example `args?.topic ?? "Review"`. Offer optional fields then. Leave implicit values to the script. For dynamic accesses, arrays or contradictory defaults, use the full JSON.

## Interpret the result

`--fail-on-agent-error` gives exit code 1 if an agent or a branch failed and keeps the partial result. The runtime status can be `completed` if the script returned a result despite that failure. The `issues` array reports branch errors in a structured form.

The CLI encodes results as JSON and valid dates in ISO format. A result that contains a cycle, a `Map`, a `Set` or a `BigInt` fails with the `OUTPUT_NOT_SERIALIZABLE` code, before the journal closes.

The `.dw/` folder is ignored by Git in this repository. A journal contains the agents' instructions and results. Choose a private storage folder if your workflow handles sensitive data.

To produce the local package, run `npm ci` then `npm pack`. The `prepack` step generates the `dw` executable and the API files in `dist/`.
