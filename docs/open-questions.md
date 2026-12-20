# Open questions

Nothing here is decided. The "proposals" come from scoping discussions; they are a starting point, not a rule. A settled question moves to `decisions.md`.

## To settle before writing code

### Q1. Runtime platform and distribution

Settled: D16.

### Q2. Start from existing work or not

Settled: D14.

### Q3. Journal format and cache key

Principle settled: D15. Still open: the exact format of the journal file, measuring the invalidation rule of the current Claude Code, and its behavior with hand-written concurrency.

### Q4. Contract with the harnesses (Executor)

Proposal:

- input: prompt, model, allowed tools, working directory or worktree, schema, skills, MCP servers, budget;
- output: normalized event stream, final result, usage, status;
- a capabilities declaration: structured output, MCP, skills, permission granularity, usage streaming or not.

The runtime checks capabilities before launching the run: a script that asks for skills on a harness that does not handle them fails at load time, not at the 40th agent. When a harness does not handle the schema natively, the runtime validates and retries. Write two adapters (for example Claude Code and Codex) before freezing the interface, to see what leaks.

### Q5. Event protocol

Consumed by the app, by the budget, and later by comparison and judges. Display in existing tools is settled by D25: the runtime additionally sends OpenTelemetry traces (OpenInference conventions). Still open: should the NDJSON stream itself be aligned with these conventions.

### Q6. Script sandbox

Settled: D17.

## Format and compatibility

### Q7. Format extensions

Provisionally settled: D19 (`dw` key). `meta.spec` to version the format remains to be decided.

### Q8. Claude Code reference version and conformance suite

The format moves from one version to the next (trigger keyword, paths, limits, resume semantics). Proposal: freeze a reference version and write a conformance suite early: replay, `null` in `pipeline()` and `parallel()`, schema retries, `Date.now()` throwing, the 4,096-item cap, the 1,000-agent cap. This suite is also what would make a future spec real.

### Q9. Claude Code limits: reproduce or lift?

- Resume limited to the session: runs can be persisted on disk.
- No user input during a run: add human validation points?
- Concurrency: configurable, with what default?
- 1,000 agents per run, 4,096 items per call.

### Q10. Size directive thresholds

The project notes say `medium` = fewer than 10 agents; the Claude Code docs say fewer than 15. Which one to keep? And does the directive remain advice to the builder (as in Claude Code) or does it also become a cap enforced by the runtime?

## Budget

### Q11. Unit

Output tokens (like Claude Code), total tokens, or cost in dollars? Harnesses do not report usage the same way.

### Q12. Granularity and overrun

Run only, or run, phase and agent? On overrun: refuse to launch the next agent (what Claude Code does), or kill the current agent (requires streaming usage)? What safety margin, given that an agent can overrun before it is seen?

## Graph and script editing (also concerns the app)

### Q13. Making the script editable by a UI

An arbitrary JS script does not translate into a static graph (loops that depend on a result, fan-out of unknown size, conditions). D10 requires the script to remain the source of truth.

Proposal: a canonical form. Agents are declared at the top of the script as named literal specs (prompt, model, harness, tools, schema, skills); the body only does orchestration.

- The inspector only modifies these literals: the AST round-trip stays simple (recast preserves formatting).
- The graph comes from static analysis for the known structure, enriched by the live execution trace (actual number of agents, paths taken).
- Control logic is edited in code, not by drag and drop.
- The builder skill enforces the canonical form.
- A linter flags that an imported script outside the canonical form can only be visualized.

### Q14. Where static analysis and the linter live

Proposal: in the runtime, so that all clients benefit.

### Q15. Rerun from a node

D15 makes it possible: each journal call carries the path of its node. One edits an agent, reruns; what does not depend on it comes from the cache. Still to define: what the app shows before the rerun (which nodes will be rerun).

## Harnesses and configuration

### Q16. Custom endpoints and local models

Harness profiles accept custom endpoints. Real cases with different providers and portability to the next major versions remain to be verified. [Harness profiles](harness-profiles.md)

### Q17. Authentication

The local app accepts a key stored in the Keychain or a connection already configured in the harness. The terms for a distributed product depend on each provider's conditions.

### Q18. An agent's terminal

In SDK mode there is no TTY. Proposal: a structured event stream (tool calls, outputs, usage), more readable than a terminal; a real pty only as an option.

### Q19. Worktree isolation

Central or secondary? Depends on Q21.

## Product

### Q20. Personal tool or distributed product?

Changes the question of keys, sandbox security, effort on UX and licensing.

### Q21. Mostly code, or generic tasks too?

Code (worktrees, migrations) or also research, documents? Determines whether git isolation is central.

### Q23. Language of the repos

French so far. English if the project is opened publicly?

### Q24. Preparing for comparison and judges

Deferred (R2), but it is probably what will distinguish the project from `/workflows` in Claude Code. The format of the journal and the events should allow comparing two runs without a redesign.
