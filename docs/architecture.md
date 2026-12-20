# Runtime architecture

As of 2026-12-16, the core, the D15 persistent journal and the Claude Code, OpenCode and Codex adapters have gone through an adversarial review; its fixes are described in the relevant sections. The `Executor` contract described below matches their implementation (Q4). Decisions live in `decisions.md`, the target behavior in `claude-code-compat.md` and adapter capabilities in `harnesses.md`.

## Overview

```
script .js ──> script/ (analysis, meta, static checks)
                 │
                 v
run.ts (runWorkflow) ──> runtime/ (shared RunContext, scopes, caps, budget)
                 │                │
                 v                v
               vm/ (script realm)        executor/ (contract, registry, D5 authorizations,
                 │    agent hooks,        D6 permissions, Claude Code, OpenCode
                 │    parallel, ...       and Codex adapters, FakeExecutor)
                 └──── host bridge ────────────┘
                                  │
                       journal/ (D15: dw-journal/1 file, resume)
                       events/  (typed stream, timestamped on the host side)
```

The script only sees objects from its own `node:vm` realm. Everything else (scheduling, executors, journal, events) lives on the host side and communicates with the script only through a narrow bridge.

## Modules

| Folder | Role |
| --- | --- |
| `src/script/` | `load.ts` parses the script with acorn, extracts `export const meta`, rejects `import`, `import()`, `import.meta`, `require()` and other exports, and detects `Date.now`, `Math.random`, `Date()` and `new Date()` without arguments. All errors are reported together in one `ScriptLoadError` with line and column. `meta.ts` evaluates the pure literal and checks the fields. |
| `src/vm/` | `bootstrap.ts`: code run in each context before the script (hooks, determinism shims, value copying). `sandbox.ts`: context creation, compilation of the body into an async function, calls to script functions. `marshal.ts`: copying values from the script to the host. |
| `src/runtime/` | `context.ts`: `RunContext`, the state shared by a run and its sub-workflows. `agent.ts`: the full path of an `agent()` call. `combinators.ts`: `parallel()` and `pipeline()`. `workflow.ts`: script execution, host bridge, `workflow()`. `scope.ts`: scopes and `AsyncLocalStorage`. `options.ts`, `schema.ts`, `semaphore.ts`, `worktree.ts`, `hash.ts`. |
| `src/executor/` | `Executor` contract (`types.ts`), registry, configuration of executors and allowed models (`authorization.ts`, D5), permission gaps, `canWrite` and `planCall` (`permissions.ts`, D6), abstract tool vocabulary (`tools.ts`), Claude Code adapter (`claude-code.ts`), OpenCode adapter (`opencode.ts`, and `opencode-api.ts` for the SDK server and client), Codex adapter (`codex.ts`, and `codex-api.ts` for the App Server), `FakeExecutor` (`fake.ts`). |
| `src/journal/` | `Journal` interface called by `agent()` (`types.ts`). `NoReuseJournal`: in memory, reuses nothing (default without `journalDir`). `FileJournal` (`file-journal.ts`): file `<journalDir>/<runId>/journal.jsonl`, lock, resume. `format.ts`: lines of the `dw-journal/1` format, reading tolerant of a truncated last line, generation folding. `writer.ts`: append write then batched fsync. `scheduler.ts`: the D15 rule at resume. |
| `src/events/` | Event types and emitter (`RunEventEmitter`). |
| `src/telemetry/` | OpenTelemetry traces (D25), active when `DW_TRACES_ENDPOINT` is set. `otlp.ts`: protobuf encoding of an OTLP export request. `tracer.ts`: batches, sending and identifiers. `run-trace.ts`: from the events and attempts of a run to OpenInference spans. |
| `src/i18n/` | Current language, typed fr/en catalogs, plurals and additive localized descriptors. Public contract: [i18n.md](i18n.md), decision D23. |
| `src/run.ts` | Public API `runWorkflow()`. |
| `src/cli.ts`, `src/cli/` | `dw` command (`run`, `resume`, `runs`, `inspect`, `check`, `graph`, `init`, `demo`, `studio`), human views, JSON and NDJSON output, full-screen Studio. Usage: README. |
| `scripts/` | Real trials against the installed harnesses (`smoke-*.ts`) and the Builder test bench (`eval-builder.ts`, cases in `builder-evals.json`), run on `dist/` after `npm run build`. Not tests: they spend tokens. |

## Language and diagnostics

The CLI resolves `--lang`, then `DW_LANG`, then `fr`; the API uses `locale`, with `fr` by default. `AsyncLocalStorage` propagates the language to loads, the run and views without a global translation variable. The fr/en catalogs have the same keys and placeholders. Primary messages are localized without changing `message`, and provider/script/user texts keep their `origin`.

Optional descriptors travel in events, results and `dw-journal/1`. `runs` and `inspect` can re-render them in another language. The language is excluded from plan and call fingerprints; the VM only receives the canonical error fields. `DW_LANG` is removed from the environment copies given to harnesses. See [i18n.md](i18n.md) for the public contract and fallbacks.

## Path of an `agent(prompt, opts)` call

1. **In the script.** The `agent` hook is a function of the script realm. It creates a promise of that realm and calls `bridge.agent(prompt, opts, ok, fail)`, a host function that no script code can reach (it only exists in a closure).
2. **Scope.** The bridge reads the current scope from `AsyncLocalStorage`, synchronously: the order of calls in a scope is the order of the script.
3. **Validation**, always synchronous: prompt of string type, options copied host-side (`toHost`) then validated. Claude Code options keep their meaning; an unknown top-level key is ignored; an unknown key under `dw` is an error.
4. **Executor and authorizations.** `dw.executor` (or its alias `dw.harness`, D21), otherwise the default executor. Literal `dw` options were already checked at load time (`src/script/dw-options.ts`). Unknown executor, disabled executor or refused model (D5): exception, before any launch. `agentType` on an executor without the capability: capability exception. Schema compiled by ajv; invalid schema: exception. Then `executor.plan()`: the executor translates the permissions (gaps, read-only guarantee) and can refuse the call (badly formed model for OpenCode...): `CAPABILITY` exception, always before the journal.
5. **Agent cap** (1,000 by default), then the counter is incremented. The budget is not checked here, so that a cached result is still served once the threshold is reached (step 8).
6. **Identity.** sha256 hash of the canonical content (prompt, executor, protocol version, effective model, effort, schema, isolation, agentType, permissions), local index, slot, occurrence number within the scope. Update of the scope's "racy" rule. `freshInputs`: has a new result (different from the recorded one) reached the call's lineage?
7. **Journal.** `journal.begin(call)` receives the identity, the path, the slot, `canWrite`, `freshInputs` and the content. `hit` answer: the recorded result is returned without launching an agent (event `agent.cached` with the reference of the original call). `live` answer: continue, with the reason for the rerun on a resumed run. On resume, `begin` may wait (see "Journal and resume").
8. **Concurrency and budget.** FIFO semaphore shared by the whole run, sub-workflows included. Once the slot is obtained, the budget is checked (other agents may have spent it while waiting), then again just before launch and before each new structured-output attempt. The threshold applies to the output tokens spent during this execution. A call refused for budget raises `WorkflowBudgetExceededError`; it already has its place in the agent counter and in `agents`, with `agent.error`. A `live` call counts as "busy" for the journal until its result is recorded.
9. **Worktree** if `isolation: 'worktree'`: serialized creation, the agent's `cwd` placed in the worktree.
10. **Permissions and start.** One `permission.gap` event per gap found by `plan()` (read-only not guaranteed, tool without equivalent, inexact translation), with the tools concerned. Then `journal.start(call)`: the `started` line is on disk (fsync) before the agent can have any effect; a failure stops the run (`JOURNAL_IO`). Then `agent.start`, with the reason for the rerun on a resumed run.
11. **Execution.** `executor.run(request, ctx)`. During execution, `ctx.onActivity` produces `agent.activity` events and `ctx.onUsage` (cumulative usage of the attempt) produces `agent.usage` events; this usage counts immediately in the usage of the agent and the run, hence in `budget.spent()`, then the final usage of the result replaces it. Without a schema: the text. With a schema and native structured output: the object, revalidated; invalid or absent: exception. Without native output: the prompt receives the schema, the answer is extracted (whole text, code block, or outermost braces) and validated; on failure, a new call with the error message and the previous answer, at most 5 failures, then an exception. The usage of each attempt counts toward the budget.
12. **End.** Worktree removed if it stayed clean, slot released, `agent.end` or `agent.error` (with the model actually used and the harness session when the executor provides them), `journal.record(call, outcome)`. If the run stopped during the call and the call did not complete, the outcome is marked `interrupted`: the journal writes no result, and a resume will see the call as unfinished. `skipped` status or terminal error: `null`. Capability errors, structured-output errors, budget errors after waiting, worktree errors: exception.
13. **Return into the script.** The bridge calls `ok(value)`; the realm code copies the value with its own constructors before resolving the promise.

`parallel()` and `pipeline()` follow the same pattern: checks in Claude Code's order (array, cap of 4,096, empty, agent cap, function types), opening of a scope per branch, per item and per step, then calling the script functions through the bridge. The budget is not checked on entry (a difference from Claude Code, see the end of the document): each agent checks it, and a refused agent becomes `null` with the summary line.

## The script realm

D17: `node:vm` ensures determinism, not security. The rules still follow the "no host object leaks" requirement, because a host object would give access to the real `Date` or to `process` through its constructor.

- The context is created with `vm.constants.DONT_CONTEXTIFY` (Node 22.8 and later): the global object belongs to the new realm. Otherwise, a prototype-less object serves as the sandbox.
- The body is compiled as `(async function () {"use strict"; ... })`, with `lineOffset: -1`: top-level `await` and `return` work and line numbers stay those of the file. The `export` keyword of the `meta` declaration is replaced by spaces; `meta` stays readable as a constant.
- Globals added to the intrinsics: `agent`, `parallel`, `pipeline`, `workflow`, `phase`, `log`, `args`, `budget`, `console`. No `require`, `process`, timers, `fetch`, `structuredClone`.
- Every value coming from the host (args, agent results, sub-workflow results, journal hits) is recreated in the realm by a bootstrap function, which uses intrinsics captured before the script runs. Promises returned to the script are created in the realm. The bridge never throws an exception toward the script: errors arrive as descriptors (`name`, `message`, `code`, type) and become `Error`, `TypeError` or `RangeError` of the realm.
- The host never awaits (`await`) a value from the script: a thenable written by the script would receive host functions. The bootstrap provides `invoke` and `settle`, which call the script function, wait inside the realm, and report the result through a callback.
- Determinism: `Date` is replaced by a function that throws when called without arguments or without `new`, otherwise delegates to the real `Date` through `Reflect.construct`, and shares its prototype; `Date.prototype.constructor` points to the replacement, so the real `Date` is unreachable. `Date.now`, `Math.random`, `Intl.DateTimeFormat#format()` and `#formatToParts()` without a date, and `Temporal.Now` if it exists, throw with a message that points to `args`. `Atomics.wait()` and `Atomics.waitAsync()` also throw: their timeout is the only timer among the intrinsics (a script could race an agent against the clock), and `Atomics.wait()` would block the host event loop.
- Left outside the shims, because they read neither the clock nor randomness: the garbage collector (`WeakRef`, `FinalizationRegistry`), the host time zone and locale (local `Date` methods, `Intl` without explicit option).
- `console.*` and `log()` format their arguments inside the realm (string as is, otherwise JSON, otherwise `String`): host-side `util.inspect` would have called script methods with host objects.
- Each sub-workflow has its own realm.

## Scopes, identity and the "racy" rule (D15)

A scope is a place in the structure of the script. The root has the empty path. Each branch of `parallel()` (`par0[1]`), each item (`pipe0[2]`) and each step (`pipe0[2].s1`) of `pipeline()`, and each child `workflow()` (`wf0`) opens a scope. Counters are kept per kind (agents, `par`, `pipe`, `wf`): adding an `agent()` does not rename the `pipeline()` calls that follow.

Each call knows its path (`pipe0[2].s1`), its local index, its slot (`pipe0[2].s1/a0`) and its occurrence number among calls with the same content in the scope. The identity is `path|hash#occurrence`. It does not depend on response times (tested).

The current scope follows `await` thanks to `AsyncLocalStorage`, including inside the script realm: verified on Node 26.6.0.

"Racy" rule, validated by a journal simulation: an epoch counter increases at each agent end; when an operation starts while another operation of the same scope is in flight and the epoch has changed since the last start in that scope, the scope is marked "racy" (its order depends on response times). The simulation applies it to agent calls; the runtime also applies it to `parallel()`, `pipeline()` and `workflow()` calls, which count as "in flight" until they finish: otherwise their identifiers (`par0`, `par1`) could swap from one run to another without anything signaling it. The list goes out in a `racy` journal line as soon as it changes, in `journal.end()` and in the run result (`racyScopes`). `parallel()`, `pipeline()` and `Promise.all` launched all at once are not "racy". A `pipeline()` left in flight while the same scope chains `agent()` calls is: that is hand-written concurrency.

Fresh inputs (`freshInputs`), to distinguish at resume "the call was modified" from "its input changed": when a rerun call returns a result different from the recorded one, its scope is marked. Calls issued afterwards in that scope, below it, and in the following steps of the same pipeline item have fresh inputs; a `parallel()`, `pipeline()` or `workflow()` that contains such a result marks the calling scope when it finishes. This is a display heuristic, not data tracking.

## Executors, authorizations and permissions

### Executor contract (Q4)

Written with the first two adapters (Claude Code and OpenCode), as Q4 proposed, then tested by a third (Codex) without changing shape. What follows describes the contract implemented in `src/executor/types.ts` as of 2026-12-16. It is not a decision: to be validated before recording it in `decisions.md`.

```ts
interface Executor {
  readonly id: string;
  readonly protocolVersion: string;          // part of a call's identity (D15)
  readonly capabilities: ExecutorCapabilities;
  plan?(input: CallPlanInput): CallPlan;     // synchronous, before the journal; throws to refuse
  matchesModel?(allowed: string, observed: string): boolean; // allowed alias against observed model
  run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult>;
  close?(): Promise<void>;                   // called by the executor's owner, never by the runtime
}
```

**Capabilities.** Each adapter declares what it actually does, not what the harness would allow in theory.

| Capability | Meaning | Claude Code | OpenCode | Codex |
| --- | --- | --- | --- | --- |
| `structuredOutput` | `native`: the harness validates and retries itself; `none`: the runtime validates and retries | `native` | `native` | `none` |
| `enforceReadOnly` | the harness guarantees an agent writes nothing | `false` | `false` | `false` |
| `toolLists` | the harness applies the `allow` and `deny` lists | `true` | `true` | `false` |
| `streamingUsage` | usage arrives while the agent runs (`ctx.onUsage`) | `true` | `true` | `true` |
| `cancel` | a running agent stops when the run's signal is raised | `true` | `true` | `true` |
| `mcp`, `skills` | the runtime can give an agent MCP servers or skills of its choice | `false` | `false` | `false` |
| `agentType` | the harness resolves `agentType` | `true` | `true` | `false` |

`enforceReadOnly` is `false` for all three: each adapter restricts the model's tools to read-only, but hooks (Claude Code, Codex), plugins (OpenCode) and configured MCP servers (Codex) run outside these rules. An agent in `mode: 'read-only'` therefore gets the restrictions, a `permission.gap` of type `read-only`, and counts as a writer for the journal (D15). `mcp` and `skills` are `false` because no `agent()` option carries them yet; harnesses load the user's own.

**Checks before launch (D5, D6).** In this order, always before the journal and before any launch:

1. missing executor (`NO_EXECUTOR`) or unknown executor (`UNKNOWN_EXECUTOR`); disabled executor or model outside the D5 list (`NOT_AUTHORIZED`);
2. `agentType` on an executor without the capability: `CAPABILITY` exception;
3. invalid schema: exception;
4. `plan(input)`: the executor translates the permissions and can refuse the call by throwing (model that is not `provider/model` for OpenCode, call without an explicit model under a D5 list for Codex...); an error that is not a `WorkflowError` becomes `CAPABILITY`. Without `plan()`, gaps and `readOnly` are derived from the capabilities (`permissionGaps`, `canWrite`).

`plan()` receives the permissions, the effective model, the D5 list (`allowedModels`), the effort, the `agentType` and the schema. It returns `{ gaps, readOnly }`. Each gap becomes a `permission.gap` event (with `tools` if it concerns certain tools), emitted before `agent.start`. `readOnly` decides `canWrite` for the journal, and only for a call in `mode: 'read-only'`.

**`run(request, ctx)`.** One attempt of an agent.

- `request`: `prompt`; `model`; `allowedModels`, the explicit D5 list, which the adapter has the harness enforce when it can (`settings.availableModels` for Claude Code; `task` delegation refused for OpenCode; thread model checked before the turn for Codex); `budget`, the run's cap if there is one (Codex then disables delegation, whose usage escapes it); `effort`; `cwd` (run folder or worktree); `schema`, absent when the runtime falls back to local validation; `permissions`; `agentType`; `label`; `phase`; `signal`, the run's stop signal.
- `ctx`: `runId`, `callId`, `attempt` (1, then 2, 3... when the runtime retries for a schema that was not respected), `path` (scope path), and two callbacks ignored once `run()` has finished:
  - `onActivity(activity)`: `text`, `tool-call` (`id`, `tool`, `input`), `tool-result` (`id`, `tool`, `ok`, `output`), `notice` (`level`, `message`, `code`). `parent` designates a sub-agent. The runtime cuts texts beyond 4,000 characters and turns them into `agent.activity` events, not journaled.
  - `onUsage(usage)`: cumulative usage of the attempt. Counted immediately in the usage of the agent and the run and in `budget.spent()`, then replaced by `AgentResult.usage`.

**`AgentResult`.**

- `status`: `ok`, `skipped` or `error`.
- `text`, and `structured` for native structured output, always revalidated by ajv.
- `usage`: `input` excluding cache, `output` reasoning included (this is what the budget counts), `cacheRead`, `cacheWrite`, `costUsd` when the harness provides it.
- `model`: the model actually used, in the harness's naming.
- `observedModels`: the models seen in the harness usage, sub-agents included. With a D5 list, the runtime compares them to the list (with `matchesModel`, which accepts for example `claude-haiku-5-5` for the alias `haiku`); a model outside the list makes the call throw (`NOT_AUTHORIZED`): the result is neither returned to the script nor reusable at resume.
- `session`: harness session or transcript, kept in the journal.
- `error`: `message`, `code`, `retryable` (a later retry may succeed), `resetsAt` (end of a usage limit, in ms since the epoch).

**Error codes** (`AGENT_ERROR_CODES`). Their effect in the script:

| Code | Meaning | Effect |
| --- | --- | --- |
| `CAPABILITY` | the executor cannot honor the request (unknown agent...) | exception |
| `STRUCTURED_OUTPUT` | no output conforming to the schema after the harness retries | exception |
| `STOP_UNCONFIRMED` | the harness does not confirm that an in-flight call has stopped | exception, the run fails; the worktree is kept |
| `OUTPUT_SCHEMA_REJECTED` | an optional native format was refused before inference | new attempt with the JSON instruction only and local validation |
| `USAGE_LIMIT` | provider usage or rate limit, distinguished from other errors | `null`, `retryable: true`, `resetsAt` if the harness provides it |
| `AUTH`, `BILLING`, `MODEL`, `PROVIDER`, `CONTEXT`, `CONTENT_FILTER`, `OUTPUT_LENGTH`, `MAX_TURNS`, `HARNESS`, `ABORTED`, `AGENT_ERROR` | credentials refused, billing, unknown model, provider outage, context exceeded, content filter, output limit, turn limit, harness not found or off-protocol, stop, other | `null` |

`agent.error` carries `retryable` and `resetsAt`. An executor that throws or returns a malformed result produces a terminal error (`null`), not a crash of the run.

**Additions compared to the step 1 contract**: `plan()`, `matchesModel()`, `close()`, `ctx.onActivity`, `ctx.onUsage`, `AgentRequest.allowedModels` and `budget`, `AgentResult.model`, `observedModels` and `session`, `AgentError.retryable` and `resetsAt`, the error codes. All added fields are optional: the step 1 tests did not change, and `FakeExecutor` can simulate activity, live usage, `plan()`, the model and the session. `tests/runtime/executor-contract.test.ts` checks the contract on the runtime side; `tests/executor/` checks each adapter against a simulated SDK or protocol.

**Not in the contract**, despite the Q4 proposal: MCP servers and skills requested by the script (no `agent()` option carries them yet), and the per-agent budget (Q11, Q12). Q4 also proposed refusing at load time a script that asks for something a harness cannot do. The options of a call are values computed during the run, so the check happens at each call, before the journal and before any launch. Only literal `dw` options are also checked at load time (D21).

### Tool vocabulary (D6)

`dw.permissions.tools.allow` and `deny` take abstract, case-insensitive names (an empty `allow` list grants no tool): `read`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `edit`, `write`, `bash`, `task` (sub-agents), `todo`, `skill`, `notebook` (`todowrite`, `agent` and `notebookedit` are aliases). The first six are the read tools: a read-only agent gets those, and only those, on a harness that can enforce it. Any other name is passed as is to the harness (MCP tool, native tool).

Rules common to the adapters:

- a `deny` wins over an `allow`;
- in read-only mode, a write tool or a native name (not known to write or not) is not granted, and the gap is reported;
- an allowed tool that does not exist in the harness is reported; a denied tool that does not exist already is;
- an inexact translation is reported (OpenCode sets `edit`, `write` and `apply_patch` as a block).

### Adapters

The runtime exposes `ClaudeCodeExecutor` (`claude-code`), `CodexExecutor` (`codex`) and `OpenCodeExecutor` (`opencode`). The guarantees and trials of each harness are described in [harnesses.md](harnesses.md).

- Claude Code: one Claude Agent SDK `query()` per agent; writing in `acceptEdits`; read-only through the list of built-in tools and without MCP; native structured output; live usage through stream events; stop through `AbortController`.
- Codex opens one turn per attempt through the App Server over stdio. It relays the cumulative usage during the turn and waits for the terminal event on interruption. It applies Codex's sandbox and reports the limits of read-only mode and tool lists. The runtime validates JSON outputs and retries if needed.
- OpenCode: one `opencode serve` server per executor (or a given server), one session per agent with its permission rules; read-only through a denied `*` rule then the allowed read tools; native structured output; live usage through `message.updated`; end detected through events and, as a fallback, through polling; approval requests refused; stop through `session.abort`.
- Custom endpoints: `env` option (added to the environment, nothing is removed) for both, `config` option (provider configuration) for OpenCode.

Authorizations (D5): `{ executors: { [id]: { enabled, models: '*' | string[], defaultModel? } } }`. Without configuration, every registered executor is allowed. With a configuration, an absent executor is refused. An agent without `model` on an executor with a model list receives `defaultModel`, or is refused: the harness's default model is not known to be in the list. For OpenCode, models are written `provider/model`.

Permissions (D6): `dw.permissions = { mode, tools? }`, `mode: 'write'` by default. What the executor cannot enforce produces a `permission.gap` event; the agent runs anyway. A `read-only` agent on an executor that does not guarantee read-only counts as a writer for the journal (`canWrite: true`).

`FakeExecutor`: responses scripted by a function (text, structured object, status, usage, latency, exception, activity, live usage, model, session), optional `plan()`, default latency, default usage, call log (`calls`, with order and timestamp), concurrency measurement (`maxInFlight`), respect of the stop signal. Without a scripted response: `fake: <label>`, and with a schema the smallest object it accepts.

## Journal and resume

### Interface

`Journal` is asynchronous. `open(run)` takes the lock and writes the header before the script. `begin(call)` decides between `hit` (cached result) and `live` (real call). `start(call)` makes the start durable and `record(call, outcome)` records the call's outcome. `racy(path)` marks a scope whose order depends on timing. `end(summary)` closes the journal after the calls have been cleaned up. Only `begin`, `record` and `end` are mandatory.

Journal choice by `runWorkflow`: `journal` (an instance), or `journalDir` (a `FileJournal` is created), otherwise `NoReuseJournal`. `resumeFrom: runId` requires `journalDir`.

### The `dw-journal/1` file

The folder `<journalDir>/<runId>/` contains `journal.jsonl`, its backup `journal.jsonl.bak` and the lock records in `locks/`. The folder is created with mode 0700 and the files with 0600, because the journal contains the full prompts and results. The `runId` becomes the folder name, with a maximum of 128 characters among letters, digits, `_`, `-` and `.`.

One JSON line per record, append only:

| Line | Content |
| --- | --- |
| `generation` | Header: `format: "dw-journal/1"`, `runId`, generation number, `workflow` (meta.name), `scriptHash` (sha256 of the script); for a resume, `resumeOf: { generation, entries }` (number of reusable calls seen at the start, rechecked at read time). |
| `started` | A launched call: `seq` (start order within the generation), `callId`, identity (`key`, `contentHash`, `occurrence`), readable path (`path`, for example `pipe0[2].s1`), `slot`, `canWrite`, `label`, `phase`, full content. Written and synced before launch. |
| `result` | End of a call: `seq`, `key`, `status` (`ok`, `skipped`, `error`), `value`, `usage`, `attempts`, `error`. Absent if the call was interrupted by the run stopping. |
| `racy` | A scope whose order depends on response times. |
| `hit`, `barrier`, `removed` | Resume decisions: recorded call served from the journal, barrier set (with the reason and the writer that sets it), call declared removed. `rank` designates the call among those the generation could reuse. |
| `end` | Run status, `error` (`code`, `message`, `line`) for a failed run, `durationMs`, scopes whose timing changed the order, `unconfirmed` marker if the effects of a writer remain uncertain, and `contextKey`, the fingerprint of the context at the end of the run (see below). |

Writes: lines are queued in order, written in batches (`appendFile`) then synced (`fsync`); an append promise only resolves once the line is on disk. `start()` and `record()` wait for their line; decision lines go out without waiting, but any later `started` line waits for them to be on disk (same queue), so no agent starts before the decisions that precede it are durable. After a write failure, the journal refuses everything (no hole in the file) and the run fails with `JOURNAL_IO`.

Reading ignores a final fragment without a line ending or a last line whose JSON is incomplete. A complete but invalid JSON record makes the journal unusable (`JOURNAL_FORMAT`), even in last position. An empty journal resumes like a new run.

Each acquisition atomically publishes a numbered file in `locks/`, with the owner's PID. A line break marks its release. When the owner has disappeared, the resume claims the next number. Several concurrent attempts can claim it, but only one obtains the lock. Older journals with a `lock` file remain readable. A `runId` that already has a journal must be opened with `resumeFrom`.

### Resume: same runId, new generation

Decision taken for this step (reversible, to be confirmed): **resume keeps the `runId`**, like Claude Code (`resumeFromRunId`). The file is never rewritten: the resume appends a **generation** (`generation` header n, then its lines) after the previous ones. Before appending anything, it copies the file to `journal.jsonl.bak`, then truncates the last cut line if there is one. The file thus keeps the whole history (what was rerun and why), readable by the app.

For the next generation, the generations are folded into a list of reusable calls, in actual chronological order: first the recorded calls that the generation served or did not settle (if they are before its barrier), in their original order, then the calls it launched, in their start order. Calls invalidated by a barrier, rerun or declared removed drop out. A served result was computed in an earlier generation, hence before everything the next generation launched: this is the chronology of side effects, the one D15 needs.

The cached result counts at its original usage in `budget.spent()` and `budget.remaining()`, so that the script finds its logical state again after a call. Only the tokens spent during the current execution enter `RunResult.usage` and the admission threshold for new attempts. The original detail is in `agent.cached.originalUsage`.

### The D15 rule (`scheduler.ts`)

1. Structural identity uses the scope, the call hash and its occurrence number. Labels and phases are for display.
2. The journal separately keeps the start order and the order in which results became available. A `hit` line can specify the new observation order of a result computed in an old generation.
3. When a writer must run, the barrier goes back to the results that may have observed its effects during their execution. A reader may have started before that writer. Only successful results can be reused.
4. A change to the script, the arguments or the execution plan triggers a cautious fallback at the first overlap with a writer. The runtime favors rerunning the calls concerned as long as their dependency cannot be demonstrated. Resuming an identical plan keeps the cache when the recorded calls remain compatible.
5. If pending results depend on a call that the script can no longer reach, the scheduler declares it removed after the end of the current tick. A removed writer also sets a barrier.

The journal keeps a context fingerprint (`contextKey`) tied to the canonical working folder and its Git commit. Authorizations count call by call: a call's fingerprint contains its effective model and the list of models allowed on its harness. Allowing one more harness, or rerunning an agent on another, therefore keeps the result of the other calls. It is read at the start of the run (`generation` header), then again at the end, once the agents have stopped (`end` line): the run's own agents can move the commit themselves. The resume compares its fingerprint to the end fingerprint of the previous generation, or to the start one when the generation has no `end` line (crash) or comes from an earlier runtime version. A commit made by the run's agents therefore does not count as a change; a commit made afterwards does. A change discards the old cache and records the reason `context-changed`. The plan fingerprint (`planKey`) covers the arguments, the authorization policy and the execution parameters. Raw values stay out of the recorded fingerprints. Uncommitted working files and external harness settings can be versioned with `resumeContext`. Older journals remain readable and their entries without verifiable context are treated cautiously.

Writing `end` can mark uncertain effects. After that marker, or after a crash with a writer launched without a recorded result, the runtime asks to check the state of the changes before resuming with `acknowledgeUnconfirmed`. After a confirmed stop, an old result without a record keeps the reason `unfinished`. The journal applies no compensation to the effects of the script.

### Resume verification

The suite `tests/journal/sim-scenarios.test.ts` compares resumed results to those of a new run for different execution orders, with an oracle that uses the intervals between start and result. The integration tests also reproduce a reader that sees the write of an agent started after it, a second resume of the modified run, a change of folder or commit and a stop without confirmation. The identical cases verify full reuse when no call has to be replayed.

### Known limits

- The journal records the fingerprints of sub-workflows loaded from disk. A missing or different fingerprint leads to a cautious resume. An old journal only contains the parent script's fingerprint.
- A call issued but never launched (waiting for a slot at the time of the stop) has no line: at resume it is "new" and, if it can write, sets its barrier as early as possible. In practice it is issued after cached results have been served, hence without effect, but this is not guaranteed.
- A writer isolated in a worktree sets a barrier like the others (a lead from the Q3 work, not simulated).
- After a crash (no `end` line), the reference fingerprint is the one from the start of the run: if an agent had committed before the crash, the resume discards the whole cache.
- Files modified by a run are not restored at resume (like Claude Code).
- A script that consults the budget during concurrent calls can see different intermediate measurements, depending on the arrival order of live usage.

## Events

`run.start`, `phase`, `agent.start`, `agent.cached`, `agent.activity`, `agent.usage`, `agent.end`, `agent.error`, `log`, `permission.gap`, `run.end`. Each event carries `runId`, `executionId` (one execution of the run: a resume gets a new one), a strictly increasing sequence number `seq` within the execution and `ts`, a host timestamp. A client that throws does not change the run. Events emitted after `run.end` are ignored. `agent.error` indicates whether the error reaches the script as an exception (`thrown: true`) or as `null`, and carries `retryable` and `resetsAt` when the executor provides them. `agent.activity` relays the normalized activity of a running agent (not journaled); `agent.usage` gives the usage of the call so far, all attempts included. `agent.end` and `agent.error` carry `harness` (`model` actually used, `session`), also in `AgentRecord.harness`. `permission.gap` carries `tools` when the gap concerns certain tools.

`call.node` links a call to the static graph: it is the `id` of the node rendered by `dw graph` (`agent:<offset>`). The script realm reads the caller's position from the V8 stack at call time, with its own `Error` settings for the duration of the capture, then the host matches it against the direct `agent()` calls found at load time. The field is missing when matching is impossible: alias, `agent` passed as a function, `eval`, sub-workflow. It does not take part in the D15 identity.

Journal: `run.start.journal` gives the file, the generation and, for a resume, the resumed generation and the number of reusable calls. `agent.cached` carries `source` (the recorded call served) and `originalUsage` (what it had cost, not to be added to the run's usage). `agent.start.rerun` gives, on a resumed run, the reason for the rerun (see above).

## API and CLI

`runWorkflow({ script | scriptPath, args, executors, defaultExecutor, permissionsConfig, concurrency, maxAgents, budget, journal | journalDir, resumeFrom, acknowledgeUnconfirmed, resumeContext, onEvent, signal, timeoutMs, stallMs, cleanupTimeoutMs, cwd, validateResult, workflows, runId })` returns `{ runId, executionId, result, usage, logs, agents, issues, racyScopes, journal? }`. `timeoutMs` bounds the script's duration (no limit by default; at the deadline, stop with `RUN_TIMEOUT`); `stallMs` sets the silence tolerated from an agent before retrying its attempt (20 minutes by default); `cleanupTimeoutMs` bounds the wait for agents to stop (15 s by default, then `STOP_UNCONFIRMED`). `issues` lists the branches of `parallel()` and `pipeline()` that failed. Rejections: `ScriptLoadError` (script refused, nothing ran), `WorkflowError` with `INVALID_RUN_OPTIONS`, `JOURNAL_NOT_FOUND`, `JOURNAL_LOCKED`, `JOURNAL_FORMAT` or `JOURNAL_IO` (journal unusable, nothing ran), `RunFailedError` (the run started then failed or was stopped; carries the logs, the agents, the usage and the script stack; code `JOURNAL_IO` if the journal stopped being writable). The script is loaded before the journal is opened: a refused script creates neither folder nor lock. Each `AgentRecord` of a resumed run carries `source` (served) or `rerun` (rerun).

The `dw` CLI is described in the README (commands, `human`, `json` and `ndjson` formats, options). Points that concern the runtime: `--executor` chooses the harnesses (`claude-code`, `codex`, `opencode`, `fake`), repeatable, the first is the default executor; without it, the fake executor (nothing is spent). `--permissions` gives the D5 configuration. Executors are closed at the end of the run (OpenCode server stopped), including after `SIGINT` or `SIGTERM`. `dw resume` and, in human format, `dw run` journal into `.dw/runs` by default; `dw run` in JSON or NDJSON only journals with `--journal-dir`. Exit code 0 if the run succeeds, 1 if the script is refused, if the journal is unusable or if the run fails, 2 for an invalid command line, 130 or 143 after `SIGINT` or `SIGTERM`.

## Dependencies

Versions verified with `npm view` on 2026-12-15, pinned exactly. Both SDKs were rechecked on 2026-12-16: 0.3.348 and 1.19.6 are still the `latest` versions.

| Package | Version | Type | Reason |
| --- | --- | --- | --- |
| `acorn` | 8.19.0 | runtime | Script parsing (allowed by the brief). 8.19.1 and 8.19.2 date from 2026-12-11; 8.19.0 (2026-10-05) leaves a margin of more than two weeks. |
| `ajv` | 8.20.0 | runtime | Schema validation (allowed by the brief). Named import `{ Ajv }`, compatible with NodeNext. |
| `typescript` | 7.0.2 | development | `tsc` (D16). Latest stable version. |
| `vitest` | 5.1.2 | development | Tests (D16). |
| `vite` | 8.4.0 | development | Mandatory peer dependency of vitest 5. Pinned so npm does not install 8.4.4, published the same day. |
| `@types/node` | 22.20.7 | development | Node types, aligned with `engines` (Node 22 or later). |
| `@anthropic-ai/claude-agent-sdk` | 0.3.348 | runtime | Claude Code adapter (D18). Current version requested by the brief, published the same day, aligned with the local CLI 2.1.348. Ships its own Claude Code binary (optional per-platform package). Its peer dependencies (`zod`, `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`) are installed by npm without appearing in `package.json`. |
| `@opencode-ai/sdk` | 1.19.6 | runtime | OpenCode adapter (D18), `v2` client. Compatible with the installed 1.18.31 server (see `harnesses.md`). The client is loaded through `v2/client`. The transitive dependency `cross-spawn` is pinned to 7.1.2. |

No other dependency: AST analysis, the semaphore, worktrees (`git` through `child_process`), the launch of `opencode serve` and the command line (`node:util` `parseArgs`) use Node alone. Both SDKs are imported on demand (`import()` at the first agent): the runtime loads without them.

## Choices made and why

- **`agentType` capability** added to the executor contract, to refuse an `agentType` before launch. An executor that discovers at run time that it cannot honor the request returns an error with code `CAPABILITY`, which becomes an exception (Claude Code throws for an unknown type) and not `null`.
- **Errors before the journal** (options, authorization, capability, schema, agent cap): exception in the script, no agent event, no entry in `agents`, no place in the counter. The budget refusal comes after the journal, when the call obtains its slot: the call then counts in the counter and appears in `agents` with an error.
- **Empty `allow` list** (`dw.permissions.tools.allow: []`): no tool granted, never all. On a harness without tool lists, it produces a `permission.gap`.
- **Body in strict mode**: the script is parsed as an ES module, which is strict.
- **`meta`**: `export const` required, a single declaration; other exports are refused (the body runs in a function); `meta` can be anywhere at the top level; unknown fields are kept.
- **Static checks on all scripts**, not only inline scripts.
- **Budget**: `null` or a positive number; 0 is refused instead of reproducing Claude Code's asymmetry (inactive cap but `remaining()` at 0).
- At the end of the script or on a stop, the runtime cancels running agents and waits for their cleanup before closing the journal and emitting `run.end`. As long as they have not finished, the journal stays locked. The CLI treats `SIGINT` and `SIGTERM` as stop requests.
- **Hook promises** marked as handled: a never-awaited `agent()` that fails does not crash the host process.
- Worktrees are created on a detached HEAD in the system temp folder. The runtime keeps a worktree that contains modifications, untracked or ignored files, or a new commit. The agent's `cwd` takes the subfolder of the run's `cwd`.
- **Named workflows**: `workflows` option of `runWorkflow`; a relative `{ scriptPath }` is resolved from the parent script's folder.
- SDKs are loaded on demand. The OpenCode adapter starts its server with a random password and stops it through `close()`. It creates one session per agent. Approval requests during a run are refused. Protocol versions are `3` for Claude Code, `2` for Codex and `4` for OpenCode. A change to the permission guarantees changes the version and invalidates the entries of the harness concerned. [Adapter details](harnesses.md)
- **Live usage** counted in `budget.spent()` as soon as it arrives, then replaced by the final usage; the cap is still checked at the launch of each agent (no stopping of a running agent, Q12).
- **Journal** (step 2): resume keeps the `runId` and appends a generation to the same file, with a `.bak` copy; only successful results are reused; a served result costs nothing to the budget; the recorded order is the actual start order; a journal write failure makes the run fail rather than launch an unrecorded agent; the CLI only writes a journal if `--journal-dir` is given. Detail and reasons: "Journal and resume".

## Known differences from Claude Code

- The budget comes from the run options and only counts that run; in Claude Code it comes from a "+500k" directive and the pool is shared with the turn's conversation.
- `workflow(name)` only knows the `workflows` option: neither `.claude/workflows/`, nor `~/.claude/workflows/`, nor built-in workflows (`deep-research`, `code-review`).
- Without native structured output, a new attempt is a new agent with the error message, not a retry in the same conversation: more expensive, context lost. With native output, the runtime revalidates the object.
- The schema is checked before launch (root `type: 'object'`, `required` included in `properties`, meta-schema). Ajv default (draft-07), formats not validated.
- `stallMs`: an attempt that no longer transmits anything (activity or usage) during this delay restarts from the same prompt, at most five times; time spent in the agent's tools or waiting for a usage limit does not count. Files already modified stay modified. After six silent attempts, `agent()` throws `AGENT_STALLED` ("agent stalled on all 6 attempts"): `null` in `parallel()` and `pipeline()`, run failure otherwise. Default: 20 minutes, `stallMs` of the run or of the call. No agent skipping by the user. `recordFailure`, cited by `internals.md`, does not exist.
- `isolation` only accepts `'worktree'`: `'remote'` throws as in Claude Code, any other value throws too. No note added to the prompt of an agent in a worktree.
- The log lines of an exceeded budget use a comma (`parallel: 2 slots dropped, token budget exceeded`); `pipeline()` writes the same summary line.
- The budget is only checked at the launch of each agent. `parallel()` and `pipeline()` do not check it on entry, whereas Claude Code (`internals.md`, 2.1.187) then rejects the whole call: after an overrun, they return `null` here with the summary line. An `agent()` refused for budget throws as in Claude Code, but counts in the agent counter. Reason: a cached result is still served after the threshold.
- Run duration unlimited by default, like in Claude Code whose documentation describes no limit (verified on 2026-12-18). `timeoutMs` and `--timeout-ms` set one, then stop with `RUN_TIMEOUT`.
- Unknown schema keywords are refused (Ajv `strictSchema`, its default setting) to catch typos (`mininum`): a schema that carries an extension such as `nullable` throws here. Claude Code's Ajv setting is not verified.
- The static check also refuses `Date()` with an argument and any access to `Date.now` or `Math.random`, even uncalled or hidden behind a local variable.
- `Intl.DateTimeFormat#format()` without a date, `Temporal.Now`, `Atomics.wait()` and `Atomics.waitAsync()` throw (Claude Code behavior not verified).
- Default label: whitespace collapsed then first 60 characters.
- Default concurrency `clamp(cpus - 2, 2, 16)`, that of `internals.md` (2.1.187); the recent tool description announces 8. The variable `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` is not read.
- Resume applies structural identity and D15 invalidation. The conformance scenarios test an identical resume from the first run. A resume after several generations may still rerun calls in the case described in [the journal limits](#known-limits).
- The journal lives in a chosen folder (`journalDir`), not under the session: a resume is possible from another process or another session. Own format (`dw-journal/1`), different from Claude Code's `journal.jsonl` (`started` and `result` lines only, `v2:` key).
- A call recorded as an error is rerun without invalidating what follows if it is read-only; in Claude Code, the first failure reruns everything that follows.
- An integer effort is passed to no harness (the Claude Agent SDK only accepts the five levels); a notice reports it.
- On OpenCode, `agentType` designates an OpenCode agent and `model` is written `provider/model`; Claude Code aliases (`haiku`, `sonnet`...) are refused there before launch.
- A rejected promise created by the script itself (not by a hook) and never awaited surfaces to the host process; the CLI displays it without crashing.
