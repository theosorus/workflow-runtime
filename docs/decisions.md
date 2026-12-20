# Decisions

What is decided. A decision only changes through a new dated entry that replaces it. Proposals still under discussion are in `open-questions.md`.

## D1. The runtime is ours

2026-12-15. The runtime runs the scripts and launches the harnesses itself. It does not drive the Claude Code runtime.

Reason: driving Claude Code would make it the executor of every agent. We would lose the choice of harness per agent, the strict budget and the ability to observe the run from the inside.

## D2. Compatible with the Claude Code format, at least at first

2026-12-15. A Claude Code workflow script runs without modification. A spec specific to the project may come later.

Reason: the goal is to take the idea of Claude Code workflows and open it up. Reference: `claude-code-compat.md`.

## D3. Two repos: runtime and app

2026-12-15. `workflow-runtime` (most of the project, built first) and `workflow-app` (the Mac app, built afterwards).

Reason: the app is one client among others. A runtime locked inside the app would be unusable without it, which contradicts the idea of opening things up.

## D4. Three harnesses in V1

2026-12-15. Claude Code, Codex, OpenCode. Nothing else to start with.

## D5. Configurable harnesses and allowed models

2026-12-15. The user chooses which harnesses are available and, for each one, which models. Neither the builder nor a run can go outside them.

## D6. Permissions: one abstract layer, visible gaps

2026-12-15. Permissions and token accounting are not expressed the same way from one harness to another (for example `allowedTools` on the Claude side, sandbox modes on the Codex side). Fine-grained permission handling is an abstract layer translated to each harness. What a harness cannot enforce is reported, all the way up to the UI.

## D7. Fine-grained budget

2026-12-15. At minimum a total cap per workflow. Unit and finer granularity: `open-questions.md`, Q11 and Q12.

## D8. Size directives

2026-12-15. Four values: `unrestricted` (no guidance), `small`, `medium`, `large`. Exact thresholds to be confirmed: `open-questions.md`, Q10.

## D9. The builder

2026-12-15. AI-assisted creation goes through a dedicated agent, equipped with a skill that gives it complete know-how on writing workflows. The user chooses its model. The need is clarified from the start with checkboxes, including an option "ask me questions to clarify the need".

## D10. The JS script is the source of truth

2026-12-15. Behind every workflow there is the JS script that drives it. A change made in the interface modifies the script.

## D11. Determinism

2026-12-15. Follows from D2. In a script, `Date.now()`, `Math.random()` and `new Date()` without an argument throw an error. Time goes through `args`. A rerun run makes the same calls again.

## D12. Local, with a Mac app

2026-12-15. Everything runs locally. The main client is a Mac app.

## D13. TypeScript

2026-12-15. The runtime is written in TypeScript. Execution platform and distribution form: `open-questions.md`, Q1.

## D14. Starting from scratch

2026-12-15. The runtime is written from scratch, without starting from `@fish59fish/dynamic-workflows`. Its good ideas were noted and carried over into the design.

Reason: a core centered on Pi, a closed list of harnesses, CLI adapters launched once, soft budgets, deviations from the Claude Code format, repository impossible to find.

## D15. Call identity and journal invalidation

2026-12-15. A call is identified by its place in the structure of the script (scope), the hash of its content and its occurrence number within the scope, never by its launch rank. The journal also records the original start order and the readable path of each call. On resume, the cache is served in the original start order. A writing-capable agent that has to run (modified, new, unfinished, removed) invalidates everything that had started after it in the original run; an agent guaranteed read-only by the permissions layer only invalidates the calls whose content changes.

Reason: a launch rank depends on response times (measured on fish: an identical resume reruns almost everything after the first step of a pipeline). Claude Code itself moved to lineage-based identity (measured on version 2.1.347). The rule "everything that follows is rerun" comes from the side effects of agents; it is only safe when read in the original chronology (simulation: lineage with the resume order reuses exposed results when a writer changes). Measurements were done on a fish engine with a fake harness.

## D16. Platform and distribution

2026-12-15. Node 22 or later, strict TypeScript in ES modules. The runtime is an npm package (`workflow-runtime`, provisional name, not published) with a `dw` CLI. The local server will come after the core. Starting tooling: `tsc` and `vitest`.

Reason: scripts are JavaScript executed in a sandbox, and both Claude Code and OpenCode have a TypeScript SDK.

## D17. Script sandbox: node:vm

2026-12-15. Scripts run in `node:vm`, which ensures determinism (D11) but is not a security boundary. Scripts are considered trusted code. `isolated-vm` or an OS-level sandbox will be studied if untrusted scripts have to run.

## D18. Priority harnesses: Claude Code and OpenCode

2026-12-15. The first two adapters are Claude Code (reference format) and OpenCode; Codex comes next. Adapters go through the SDKs rather than a CLI launched once, to get events and usage in streaming (strict budget, activity stream).

Reason: OpenCode gives access to cheap tokens, ideal for running real workflows during development.

## D19. Format extensions under `dw` (provisional)

2026-12-15. Options specific to the runtime live under a single key of `agent()`: `agent(prompt, { ..., dw: { executor, permissions } })`. Claude Code options keep their meaning. Provisional: to be reviewed with the future spec (R3).

## D20. Conversational builder in the CLI

2026-12-16. `dw builder` receives the discussion and the current script on every turn. The runtime hands the writing to a dedicated agent, checks the proposals with its analyzer and returns the message and the script to the client. The client keeps the discussion and decides when to apply a proposal.

Reason: a single key limits the risk of collision with a future Claude Code option (Q7).

## D21. `dw.harness`, load-time checks and Builder fixes

2026-12-17. This decision refines D19 and D20.

- `dw.executor` remains the canonical name. `dw.harness` is accepted as an alias and `dw.executor` wins if both are present. The identifier `claude` designates `claude-code`. The journal and the graph only see the canonical form.
- Literal `dw` options are checked when the script is loaded (`check`, `graph`, `run`, Builder), with the line and a suggestion. Computed values are still checked at call time. Harness identifiers are only checked if the caller provides the list of known harnesses, which the CLI does.
- The events of a call indicate the static graph node it comes from (`call.node`).
- The Builder respects the harnesses named by the user, agent by agent, and has a rejected script fixed by itself, twice at most. Without `--model`, it uses the harness default model.
- The journal keeps the cause of a run's failure.
- On resume, the model policy counts call by call. Allowing one more harness or handing an agent to another harness only reruns the calls concerned.

- OpenCode: during a run, nobody can answer an approval request. An `ask` rule of the agent therefore becomes `deny`. A rejected request ended the turn without a response, whereas a refusal by rule is an error that the agent reads and works around. Tools lost this way are reported (`APPROVAL_DENIED`).
- A lost connection to the provider has the code `PROVIDER`, not `AGENT_ERROR`.
- In the graph, a computed `label` keeps its text and names its variables, for example `Audit {file}`.
- `allowedHarnesses` in the Builder request: the harnesses chosen in the interface are a rule, not a sentence in the text. The runtime gives it to the Builder and then checks it on every `agent()` of the proposed script: absent, computed or excluded harness (`HARNESS_NOT_ALLOWED`). Automatic fixes apply. A script that keeps an excluded harness is never transmitted, because at launch the script is enough to authorize its harnesses (A14 of the app).
- Worktree and folder without Git: the Builder preview says whether the folder is a Git repository and names the repositories it contains. A proposed `isolation: "worktree"` outside a repository is refused at check time and fixed. Observed on 2026-12-18: a workspace grouping two repositories made the implementation agent fail after 2 minutes of analysis.
- OpenCode: "This model is not available in your subscription tier" has the code `MODEL`, not `AUTH`. The key works, it is the model that is not included with this provider (observed on 2026-12-18 with `mistral/mistral-5-flash`, while `openrouter/mistralai/mistral-5-flash` answered). The Builder takes the harness default model when a model name matches several providers.
- `dw builder --cwd`: the Builder reads the project before proposing. The runtime attaches to each turn a bounded preview (tree according to `.gitignore`, instructions, manifests, Git state, no secret content) and gives the Builder `glob` to explore the structure. The Builder designs, it does not diagnose: it does not read the code, that work falls to the workflow agents (user's choice, 2026-12-18). Codex cannot restrict its tools one by one: for it, the rule goes through the instructions and the gap is reported. Claude Code then has 16 turns instead of 4. Before this fix, the Builder profile imposed an empty tool list that overrode that of the turn: with a folder, the Builder designed the workflow blind (observed for real on 2026-12-18: no reads, script without the project's files or test command).
- `dw resume --trust-read-only` lets the user treat a read-only agent as a reader, even though the harness does not guarantee it. The D15 rule remains the default, and the journal keeps recording what is guaranteed.

Reason: a real Builder wrote `dw: { harness: "codex" }` for "only Codex harnesses". The word comes from our own docs. The script passed analysis and preview, then three runs failed without launching an agent and without leaving the cause in the journal.

## D22. No default time limit, restart of silent agents

2026-12-18.

- A run no longer has a default time limit. `--timeout-ms` sets one if needed.
- An agent whose attempt transmits nothing for `stallMs` restarts from the same prompt, at most five times. Time spent in its own tools and waiting for a usage limit do not count. After six silent attempts, the call fails with `AGENT_STALLED`. This is the documented behavior of Claude Code.
- `stallMs` is 20 minutes by default. `--stall-ms` changes it for the whole run, `agent({ stallMs })` for one call. Claude Code does not publish its default value; 20 minutes is the silence threshold of Agensh (`skills/library/silence_watchdog.py`).

Reason: a real internationalization workflow (OpenCode, Mistral) was stopped after 30 minutes while its two implementation agents were still working. The global limit cut a healthy run and protected no better than silence detection against a blocked harness. Claude Code does not limit the duration of a run.

## D23. French and English interface, additive diagnostic descriptors

2026-12-18. The runtime exposes `fr` and `en`, with French as the default. The CLI accepts `--lang` on all commands and `DW_LANG`, with priority flag > variable > fr. The API exposes `locale`. An explicit invalid language produces `INVALID_LANGUAGE` and the CLI exits with code 2. Resolving `system` remains the responsibility of the app.

User-facing messages have typed fr/en catalogs with identical keys and placeholders. Errors, issues, notices, gaps, events and journals keep their original `message` and optionally add `localizedMessage`, `messageKey`, `params`, `origin` and `locale`. Existing codes do not change. Fallback follows the requested language, then French, then the stable key and the original text explicitly marked as untranslated. Provider, script and user texts are not pseudo-translated.

Language is presentation data: it enters no hash, planKey or protocolVersion. The copy of errors inside the VM keeps only the canonical fields. `DW_LANG` is removed from the environments copied for harnesses without modifying the calling process's variable. The public contract and the app integration points are in `docs/i18n.md`; no code is imported between the two repositories.

Reason: allow an immediate switch on the client side without breaking old clients, scripts, journals or the determinism of D2/D11/D15.

## D24. The Builder designs according to explicit principles, measured on a test bench

2026-12-18.

- The Builder skill (`src/cli/builder-skill.ts`, in French and English) teaches design, not only the format: when a workflow is useful and at what size, five questions before writing (elements, common contract, shape, verification, return), canonical shapes with code, the complete instruction of each agent, the circulation of compact data under a schema, writers with disjoint scopes with a single owner per shared file, the command that succeeds as the exit gate, bounded loops, and a final review of the script.
- It leaves the message catalog: its code examples contain braces, which catalog interpolation would take for parameters.
- Size directives follow those of Claude Code: fewer than 5, 15 or 50 agents in total, fan-out included.
- `scripts/eval-builder.ts` measures the Builder on eleven realistic requests (`scripts/builder-evals.json`) through `dw builder`. Any change to the skill is measured before and after. With Mistral 5 Flash on OpenCode: 31 checks out of 36 and 7 complete cases out of 11 with the old prompt, 36 out of 36 and 11 out of 11 with this one.

Reason: the translation run of 2026-12-18 gave half of a job of about a hundred files to each of two agents. Each small modification cost a model call with 200,000 to 350,000 tokens of context, and the run lasted over an hour. The previous prompt said nothing about splitting, and its example passed free text from one agent to another.

## D25. OpenTelemetry traces, sent by the runtime to Phoenix

2026-12-20. When `DW_TRACES_ENDPOINT` gives the address of an OTLP/HTTP receiver (for example Phoenix on `http://127.0.0.1:6006`), `dw run`, `dw resume` and `dw builder` send the trace of each run and each Builder turn. Without the variable, nothing changes. Simulations are not traced.

- One trace per execution. The root is the run (CHAIN: arguments as input, result as output), then its phases (CHAIN), then each agent call (AGENT: prompt, response, harness, model, usage and actual cost in `dw.usage.*`). A Builder turn is the root of its calls. `session.id` is the run id, shared by its resumes, or `DW_TRACES_SESSION` for the Builder (the app puts the conversation id there).
- For Claude Code, the adapter gives each attempt `TRACEPARENT` and the Claude Code OpenTelemetry variables (traces in beta, prompts and tool details included, metrics and logs left off unless the user configures them). Its `claude_code.interaction`, `llm_request` and `tool` spans are placed under the agent. Verified with Claude Code 2.1.353 through the SDK and through `claude -p`. Source: https://code.claude.com/docs/en/monitoring-usage, read on 2026-12-19.
- For harnesses that export nothing (OpenCode, Codex, the `nativeTraces` capability absent), the runtime adds one LLM span per attempt, which carries the tokens, and one TOOL span per tool call taken from the activity. Phoenix only counts tokens on LLM spans: each token is counted once.
- Attributes: OpenInference conventions (`openinference.span.kind`, `input.value`, `llm.token_count.*`, `session.id`, `metadata`), read on 2026-12-19 in the Arize-ai/openinference repository. Langfuse accepts them too. The Phoenix project comes from the resource attribute `openinference.project.name`: `dynamic-workflow` and `dynamic-workflow-builder`.
- Protobuf encoding written by hand (`src/telemetry/otlp.ts`, based on opentelemetry-proto), without dependencies: Phoenix refuses JSON over HTTP (415), and spans are derived from events, with no need for the OpenTelemetry SDK context.
- Agent spans are sent when they end, in batches of one second. The run and its phases are sent at the end of the run. A missing receiver is reported once on stderr and never changes the run. Shutdown waits 3 seconds at most.
- Phoenix computes its own cost from its price table and ignores `llm.cost.*` (verified): the actual harness cost is in `dw.usage.cost_usd`.

Reason: the user wants to review all their calls, Builder included, in a free tool. Phoenix runs locally, without usage limits, in a single process; self-hosted Langfuse requires seven containers and 16 GB of memory recommended. Traces stay on the machine, and the standard export allows switching receivers by changing the address. Answers Q5 for display in existing tools.

## Deferred

- R1. Decision model (knowing whether a workflow is relevant for a task): second phase.
- R2. Workflow comparison, judges exposed over MCP, optimization loops on a cost function: eventually.
- R3. Own spec of the format: later, if the idea is pushed beyond Claude Code compatibility.
