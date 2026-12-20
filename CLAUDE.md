# workflow-runtime

Dynamic workflow runtime, compatible with the Claude Code format, that orchestrates several harnesses. Full context: `docs/vision.md`.

## Status

Core, D15 journal and Claude Code, Codex and OpenCode adapters in place (D16 to D19). TypeScript (D13), Node and the `dw` CLI. Before writing code, creating a project (package.json, tsconfig) or adding a dependency, check that the corresponding question is settled in `docs/decisions.md`. If not, ask the user.

## Where things are

- `docs/decisions.md`: decisions made. They are authoritative.
- `docs/open-questions.md`: everything not decided, including proposals already discussed. A proposal is not a decision.
- `docs/claude-code-compat.md`: reference behavior of the Claude Code format.
- `docs/harnesses.md`: Claude Code, Codex, OpenCode.

When a question is settled with the user: remove it from `open-questions.md` and add it to `decisions.md` with the date and the reason.

## Project rules

1. The runtime is ours. It does not drive the Claude Code runtime: it runs the scripts and launches the harnesses itself.
2. Claude Code compatibility: a valid Claude Code workflow script runs without modification. Our extensions are additive (new options, new fields) and never change the meaning of an existing option.
3. V1 harnesses: Claude Code, Codex, OpenCode, nothing else. Harness-specific code stays in its adapter.
4. The user configures the allowed harnesses and, for each, the allowed models. A run cannot use a harness or model that is not allowed.
5. Permissions: a single abstract layer, translated to each harness. What a harness cannot enforce is reported explicitly, never silently ignored.
6. Determinism: in a script, `Date.now()`, `Math.random()` and `new Date()` without an argument throw an error. Time and randomness go through `args`. A rerun run makes exactly the same calls.
7. The JS script is the source of truth of a workflow. A change made from a UI translates into a change to the script.
8. The runtime depends on no UI. What a client needs goes through the public interface (CLI, local API, event stream), usable by any client.
9. The decision model (is a workflow needed for this task?) is for later: do not build it now.

## External facts

Claude Code, Codex and OpenCode change fast. Any claim about their behavior, options or versions cites its source and verification date. Do not guess an API: read it.

`../workflow-skill/` contains reference material. `workflow-author/references/internals.md` there comes from reverse engineering the Claude Code binary: use it to understand behavior, never copy its code.

## Language

Docs and discussion in English, code identifiers in English.
