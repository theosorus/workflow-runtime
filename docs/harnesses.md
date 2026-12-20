# V1 harnesses

Only three harnesses: Claude Code, Codex, OpenCode (D4). Claude Code and OpenCode use their SDKs (D18). Codex uses its App Server protocol. The common contract (Q4) is described in `architecture.md`, section "Executor contract".

Everything below was verified on 2026-12-15 unless stated otherwise: versions with `npm view`, options in the installed `.d.ts` files, OpenCode behavior in the JavaScript bundle of the installed binary (read with `strings`, never copied), real runs at the end of the document.

Rechecked on 2026-12-16: `npm view` still reports 0.3.348 (`latest` and `next`) for `@anthropic-ai/claude-agent-sdk` and 1.19.6 (`latest`) for `@opencode-ai/sdk`; the local CLIs are unchanged (`claude` 2.1.348, `opencode` 1.18.31). The Claude Agent SDK options used by the adapter were reread in `sdk.d.ts` (`verbatimPrompts`, `permissionPrompts`, `spawnClaudeCodeProcess`, `settings.availableModels`, `effort`, `outputFormat`, `agent`, `tools`, `strictMcpConfig`, `env`). `Options.effort` only accepts the five named levels; integer effort exists only in `AgentDefinition`, hence the `EFFORT_IGNORED` notice.

## Versions

| Harness | Package | Installed version | Published on | Local CLI |
| --- | --- | --- | --- | --- |
| Claude Code | `@anthropic-ai/claude-agent-sdk` | 0.3.348 | 2026-12-15 | `claude` 2.1.348 |
| OpenCode | `@opencode-ai/sdk` | 1.19.6 | 2026-11-17 | `opencode` 1.18.31 (Homebrew) |
| Codex | App Server v2 built into the CLI | | | `codex` 0.172.0 |

- The Claude Agent SDK ships its own Claude Code binary in a per-platform optional package (`@anthropic-ai/claude-agent-sdk-darwin-arm64`, 327 MB uncompressed); the adapter uses it by default, and `pathToClaudeCodeExecutable` allows using another binary. Its peer dependencies (`zod` ^4, `@anthropic-ai/sdk` >= 0.93.0, `@modelcontextprotocol/sdk` ^1.29) are installed by npm: `zod` 4.6.7, `@anthropic-ai/sdk` 1.21.0, `@modelcontextprotocol/sdk` 1.32.2. According to its README, the main entry point bundles them; the adapter only imports types from them.
- `@opencode-ai/sdk` depends on `cross-spawn` 7.0.6, which has three critical `npm audit` alerts, all specific to Windows (command or argument injection). The adapter does not use the SDK's launcher (it starts `opencode serve` with `node:child_process`).
- Both SDKs are loaded on demand (`import()` at the first agent): the runtime starts without them.

### OpenCode SDK 1.19.6 versus CLI 1.18.31

The client used is `@opencode-ai/sdk/v2`: the v1 client (package root) has neither `format` nor `structured`. Compatibility check, without any model call:

- `opencode serve` (1.18.31) serves its OpenAPI specification on `/doc`. Its 162 paths are exactly the 162 URLs of the v2 client, and its 89 event types are exactly those of the SDK.
- The bodies of `POST /session` (`permission`) and `POST /session/{id}/prompt_async` (`format`, `variant`, `model`, `agent`, `tools`) are identical on both sides; so are the fields read (`AssistantMessage`, `ToolPart`, `StepFinishPart`, `TextPart`).
- The tests in `tests/executor/opencode-sdk.test.ts` run the real v2 client against a simulated `fetch`: paths, `directory` parameter, bodies and authentication header.
- Rechecked on 2026-12-16 with a script outside the repository: `opencode serve` 1.18.31 started on the loopback interface, `/doc` read, then compared with `dist/v2/gen/sdk.gen.js` and `dist/v2/gen/types.gen.d.ts`. Identical result: 162 paths on both sides, 89 event types on both sides, no difference.

On OpenCode 1.18.31, `GET /session/{id}/message` can fail when a user message carries a `json_schema` `format`. The adapter then rereads the persisted messages from most recent to oldest with `limit=1` and `X-Next-Cursor`. Pages with a cursor follow a distinct encoding in this version. The last response can be recovered after the stream is cut. [Pagination implementation in OpenCode 1.18.31](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts#L98)

## What each SDK allows, and what the adapter does with it

| Need | Claude Code (Agent SDK) | OpenCode (SDK v2 + server) |
| --- | --- | --- |
| Process | One `query()` per agent: one Claude Code process, one session. | One `opencode serve` server per executor (free loopback port, random password `OPENCODE_SERVER_PASSWORD`, basic authentication), or an existing server (`baseUrl`). One session per agent. |
| Model | `Options.model`, aliases accepted (`haiku` gave `claude-haiku-5-5`). Without a model: the CLI's own. | `provider/model` (otherwise the runtime refuses the call before launching it). Without a model: `config.model`, otherwise the first valid entry of the TUI recent list (`~/.local/state/opencode/model.json`), otherwise the best model of the first provider (bundle, `Provider.defaultModel`). |
| Effort | `Options.effort` (`low` to `max`). An integer effort is not an option: ignored, with a notice. | Model variant (`variant`) if the model declares it (`config.providers`, `variants` field). Without a model known before the call, the variant is ignored and a notice is emitted. |
| Directory | `Options.cwd`. | `directory` parameter of each request (one OpenCode instance per folder, worktrees included). |
| Structured output | Native: `outputFormat: { type: 'json_schema', schema }`, result `structured_output`, failure `error_max_structured_output_retries`. | Native: `format: { type: 'json_schema', schema, retryCount }` (2 by default according to the bundle; the adapter passes 4), result `AssistantMessage.structured`, failure `StructuredOutputError`. |
| Write (`mode: 'write'`) | `permissionMode: 'acceptEdits'`, like the agents of Claude Code workflows. The user's settings apply. | Rules of the OpenCode agent (default `build`) unchanged. |
| Read-only | Restricted at the tool level, without guarantee (see "Known gaps"): `Options.tools` keeps only Read, Grep, Glob, WebFetch, WebSearch; Edit, Write, NotebookEdit, Bash, PowerShell are also in `disallowedTools`; `strictMcpConfig` with `mcpServers: {}` removes every MCP tool. `permissionMode: 'default'`. | Guaranteed by session rules: `*` denied, then read, grep, glob, list, webfetch, websearch allowed (unless the agent disables them itself), then the agent's own rules for these tools and for `external_directory` (whatever requires an approval, such as a `.env` or an external folder, is denied: nobody can answer during a run, and OpenCode 1.18.31 ends the turn without a response when a request is rejected, read in the bundle on 2026-12-17). |
| Tool lists | `allow`: `Options.tools` (built-in tools) and `allowedTools` (pre-approval); an empty list gives `tools: []` (no built-in tool, according to `sdk.d.ts`) and removes MCP servers; `deny`: `disallowedTools`. | `allow`: `*` denied then the listed tools allowed (none for an empty list); `deny`: one deny rule per tool. |
| Approval requests | `permissionPrompts: 'none'` refuses requests without interaction. `verbatimPrompts: true` passes the prompt as produced by the script. | `permission.asked` and `permission.v2.asked` get a refusal, `question.asked` too; the `question`, `plan_enter`, `plan_exit` tools are removed. |
| Stop | `Options.abortController`, then `Query.close()` and waiting for the subprocess to exit. A forced or unconfirmed end produces `STOP_UNCONFIRMED`. | `session.abort` sent independently of polling. REST calls have a 10 s timeout by default. The runtime asks for proof of stop and reports `STOP_UNCONFIRMED` if the server does not provide it. |
| Live usage | `includePartialMessages`: `message_start` and `message_delta` (cumulative usage per API message, deduplicated by identifier). | `message.updated` events: tokens and cost of each assistant message, sub-sessions included. |
| Final usage | `result.modelUsage` (all model calls, sub-agents included) and `total_cost_usd`. | Reconciliation of the stream and of the messages of each session by identifier. Output includes reasoning tokens. An incomplete collection produces a notice. |
| Activity | `text` and `tool_use` blocks of assistant messages, `tool_result` blocks of user messages; `parent_tool_use_id` for sub-agents. | `message.part.updated`: finished text part, tool part (running, finished, in error), `retry` part; `session.status` of type `retry`. |
| Usage limit | `rate_limit_event` (`status: 'rejected'`, `resetsAt`), `rate_limit` error of a message, `api_error_status` 429, `api_retry` with `usage_limit`. | `APIError` with status 429, with `Retry-After`. |
| Other errors | `authentication_failed` and neighbors, `billing_error`, `model_not_found`, `overloaded`, `server_error`, `max_output_tokens`, `prompt_too_long`. | `ProviderAuthError`, `APIError` (401, 402, 404, 5xx), `ContextOverflowError`, `ContentFilterError`, `MessageOutputLengthError`, `MessageAbortedError`. |
| `agentType` | `Options.agent` (agent from settings or plugins); refused if absent from the `agents` list of the `init` message. | OpenCode agent (`build`, `plan`, `explore` or a user agent); refused if not in `app.agents`. |
| Custom endpoint | Environment variables: the adapter's `env` option is added to the runtime's (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`...). Without the option, the process inherits the environment as is; nothing is removed. | Provider configuration: the `config` option goes into `OPENCODE_CONFIG_CONTENT`, merged last over the user's configuration (bundle help text), for example `provider.<id>.options.baseURL`. The `env` option is added to the server's environment. |
| Authentication | CLI session (`claude auth status`, claude.ai login) or `ANTHROPIC_API_KEY`. | Credentials from `~/.local/share/opencode/auth.json` (`opencode providers list`). |
| MCP, skills | Profile selection in the SDK's `mcpServers`. Named skills are read by the runtime and added to the instructions. | MCP selection through server configuration and session rules. The profile's skills are added to the instructions. |

See [Harness profiles](harness-profiles.md) for configuration values, their scope and permission differences.

## Models and permissions

With an explicit D5 list, the runtime checks the requested model and passes the list to the harness. Claude Code receives it in `settings.availableModels`. OpenCode receives the explicit model and disables delegation through `task`, because delegation can choose another model. Final usage exposes the observed models when the harness provides them. A result for which the harness reports a model outside the list fails before it is returned to the script or reused. Native authorization depends on the profile and on the server's effective policy. The final observation can happen after spending. [Claude model settings](https://code.claude.com/docs/en/model-config#restrict-model-selection) · [Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript)

Both adapters restrict the tools of a read-only call. The journal treats these calls as potential writers when the harness inherits hooks or plugins. `permission.gap` events give the reason. [OpenCode V1 plugins](https://opencode.ai/v1/docs/plugins/#from-local-files)

## Known gaps

- **Claude Code.** Read-only restrictions apply to the agent's tools. Hooks loaded from settings can still write. The runtime reports this limit with `permission.gap` and classifies the call as a writer for D15. The adapter reads `SDKRateLimitInfo.resetsAt` in seconds, by analogy with `api_retry.usage_limit.resets_at`. [SDK settings and hooks](https://platform.claude.com/cookbook/claude-agent-sdk-01-the-chief-of-staff-agent)
- **OpenCode.** Being unable to read the most recent page produces a `HARNESS` error. If an older page is missing, the spending already observed is kept and a notice says the collection may be incomplete. Without a known model, the effort variant is ignored. The CLI closes the server it started after a handled stop, including `SIGINT` or `SIGTERM`. An application that uses the adapter directly calls `close()` to release the server. The user's MCP tools are removed in read-only mode and kept in write mode.
- **Both**: structured output is checked again in the runtime (ajv). Tool names come from the abstract vocabulary of the runtime or of the harness (see `architecture.md`); whatever does not translate exactly produces a `permission.gap`.

## Real runs of 2026-12-15

Scripts: `scripts/smoke-claude-code.ts`, `scripts/smoke-opencode.ts`, `scripts/smoke-opencode-workflow.ts` (`npm run smoke:...`). Each first checks that the harness is installed and authenticated, otherwise it stops without launching anything.

- **Claude Code, one agent** (`haiku` model, read-only, with schema): result `{ word: 'pong' }`, model `claude-haiku-5-5`, 5.4 s, usage input 2, output 52, cache write 5,290, cost 0.0011 USD. Activity: the structured output tool call and its result, and a "close to the usage limit" notice (`rate_limit_event` `allowed_warning`). The script ran inside a Claude Code session: it removes from the launched process's environment the variables specific to the enclosing session (`CLAUDE_CODE_SESSION_ID`, messaging socket...).
- **OpenCode, one agent** (default model, read-only): OpenCode chose `openai/gpt-5.6-terra` (TUI recent list, no configured `model`), whose key is rejected by OpenAI (401). The adapter returns an `AUTH` error, 0 tokens spent. Run once, as planned; not rerun.
- **OpenCode, mini-workflow** (`scripts/fixtures/mini-pipeline.workflow.js`: 2-stage pipeline over 2 items, read-only, the 2nd stage with schema), on `opencode/big-pickle`, a free OpenCode Zen model (cost 0) chosen because the default model is unusable. The first two attempts failed at stage 2 and exposed two defects, now fixed: the unreadable message list (above), then OpenCode's `StructuredOutput` tool removed by the read-only `*` rule (it is added after tool resolution and then filtered by session rules; it is now explicitly allowed). Third attempt: 4 agents succeeded in 7.9 s, result `[{ word: 'grapple', letters: 7 }, { word: 'giver', letters: 5 }]`, usage input 65,355, output 353, cost 0; stage 2 of `river` finished before that of `apple`. Identical resume: generation 1, 4 agents out of 4 served from the journal, 15 ms, 0 tokens, same result.

On 2026-12-16, after the review, the mini-workflow on `opencode/big-pickle` again ran the four agents for 0 USD. The resume returned the same result with four cached responses and zero tokens.

On 2026-12-16 around 02:45, the three runs were rerun once each on the current code (`npm run build`, then `node scripts/<run>.ts`, Node 26.6.0):

- **Claude Code, one agent** (`haiku`, read-only, with schema): `{ word: 'pong' }`, model `claude-haiku-5-5` (also in `observedModels`), 3.3 s, usage input 2, output 153, cache write 5,268, cost 0.00113 USD. Events: one `read-only` `permission.gap` (hooks), two live `agent.usage`, the structured output tool call and its result, the `USAGE_LIMIT_WARNING` notice.
- **OpenCode, one agent** (default model, read-only): OpenCode again chose `openai/gpt-5.6-terra`, and the key is still rejected (`AUTH` error, 0 tokens). The TUI recent list now starts with `deepseek/deepseek-v4-flash` then `mistral/mistral-medium-latest`, but these two models do not appear in their providers' lists (`opencode models deepseek`, `opencode models mistral`). The choice confirms the "first valid entry of the recent list" rule described above.
- **OpenCode, mini-workflow** on `opencode/big-pickle`: 4 agents succeeded in 11.4 s, result `[{ word: 'grapple', letters: 7 }, { word: 'quiver', letters: 6 }]`, usage input 65,592, output 519, cache read 85, cost 0. Activity: 2 texts, 2 tool calls and their results, 14 `agent.usage`. Identical resume: generation 1, 4 agents out of 4 served from the journal, 24 ms, 0 tokens, same result. No `opencode serve` or Claude Code process remained after the runs.

## Codex

On 2026-12-16, the adapter was verified with the v2 types generated by `codex` 0.172.0. It starts `codex app-server` on stdio and opens one thread per attempt in the agent's directory, worktree included. The App Server delivers usage updates during the turn and confirms its interruption. The TypeScript SDK 0.177.4 delivers usage through `turn.completed`. [App Server protocol](https://learn.chatgpt.com/docs/app-server) · [TypeScript SDK events](https://github.com/openai/codex/blob/rust-v0.177.4/sdk/typescript/src/events.ts)

- `model` is passed to the thread and the named effort levels to the turn. With a list of allowed models, the adapter compares the returned model before launching the turn and interrupts it if Codex announces a model that is not allowed. A budget or a model list requires disabling delegation. The adapter checks the thread's effective configuration before `turn/start`. In other runs, a delegation triggers `USAGE_INCOMPLETE`, because sub-agents account for their usage separately. [App Server protocol](https://learn.chatgpt.com/docs/app-server) · [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference)
- The runtime applies `read-only` or `workspace-write` and the `never` approval policy. The read-only sandbox covers Codex's local tools. Configured hooks and MCP tools can still have side effects, so such a call emits `permission.gap` and counts as a writer for D15. Per-agent tool lists also produce a `permission.gap`. [App Server protocol](https://learn.chatgpt.com/docs/app-server) · [Codex hooks](https://learn.chatgpt.com/docs/hooks)
- Simple schemas that respect the Structured Outputs limits are sent through `outputSchema`. If the provider rejects this format before inference, the runtime checks the budget then retries with the JSON instruction and local validation. Ajv validates all structured responses. `thread/tokenUsage/updated` feeds the budget with the thread's usage, including reasoning in output tokens. [App Server protocol](https://learn.chatgpt.com/docs/app-server) · [Structured Outputs limits](https://developers.openai.com/api/docs/guides/structured-outputs#objects-have-limitations-on-nesting-depth-and-size)
- The adapter loads Codex's local profile. For a custom provider, use Codex's configuration or pass the necessary environment variables in `CodexExecutor({ env })`. [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference)

The offline run with the real binary opened a thread and confirmed the interruption of a turn. The runtime tests simulate the protocol on stdio to verify the result, activity, permissions, accounting and connection loss.

## Out of V1

No other harness for now. For the record, `@fish59fish/dynamic-workflows` also handles Pi.
