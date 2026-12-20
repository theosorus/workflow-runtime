# Harness profiles

A client can provide a configuration profile to `dw run`, `dw resume` and `dw builder` in the `DW_HARNESS_CONFIG` variable. Each execution uses the client's profiles for the harnesses it launches. The `--permissions` policy still defines the allowed harnesses and models.

## Format

```json
{
  "version": 1,
  "revision": "local-profile-v3",
  "executors": {
    "opencode": {
      "provider": {
        "id": "lmstudio",
        "name": "LM Studio",
        "baseURL": "http://127.0.0.1:1234/v1",
        "adapter": "openai-compatible",
        "models": ["my-model"]
      },
      "permissions": {
        "mode": "write",
        "tools": { "deny": ["bash"] }
      },
      "skills": [
        { "name": "notes", "path": "/path/to/notes/SKILL.md" }
      ],
      "mcpServers": {
        "docs": { "url": "https://example.test/mcp" }
      }
    }
  }
}
```

A provider also accepts `apiKey`. For Claude Code, `apiKeyMode` is `api-key` or `bearer` for an Anthropic-compatible gateway. An OpenCode provider can use the `openai-compatible`, `openai` or `anthropic` adapter. With a catalog model and no custom endpoint, leave the `adapter` field absent to keep the native adapter. The models of the OpenCode provider are identifiers without the provider prefix, for example `my-model`. In the script and in the allowed-models policy, the same model is selected with `lmstudio/my-model`.

A local MCP server accepts `command`, `args` and `env`. An HTTP MCP server accepts `url` and `headers`. Put tokens and passwords in the provided authentication fields, variables and headers. The CLI removes the `DW_HARNESS_CONFIG` envelope from its environment before instantiating the harnesses. It passes the credentials to the process concerned and masks the values it finds in events or results.

## Effect on agents

The permissions profile sets what the agent can request. Read-only mode prevails, allow lists intersect and denials accumulate. Harness limits still produce `permission.gap` events. A read-only profile removes the managed MCP servers for the call.

A call can choose the profile's resources by name.

```js
return await agent("Write a summary sheet from the documentation.", {
  dw: { skills: ["notes"], mcpServers: ["docs"] }
})
```

A missing field takes the resources available in the profile. An empty list takes none. Each explicit name must be defined in the harness's active profile. For a skill, the path can point directly to a Markdown file or to a folder containing `SKILL.md`. The runtime adds the selected text to the agent's instructions. The skill alone grants no additional permission.

The builder uses the configured provider and model, with a read-only policy and no agent tools. With a custom OpenCode endpoint, the runtime checks the response as textual JSON, which makes it possible to use a model without tool calls.

The journal uses a fingerprint of the effective settings and of the content of the selected skills to avoid reusing an incompatible call. The fingerprint excludes the values of API keys, variables and headers. The client can change the non-secret `revision` after a credentials change.

## Harness specifics

- **Claude Code** accepts a gateway compatible with the Anthropic API. The MCP profile uses `strictMcpConfig` to apply the selection. The SDK can inherit hooks and managed rules, which limits the read-only guarantee. [TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
- **Codex** uses the Responses API with a custom provider. Local or HTTP MCP selection is checked before the call, and unselected inherited servers are disabled in the run's process. Abstract tool lists remain partially supported. [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- **OpenCode 1.x** configures providers, models and MCP servers on the local server launched by the runtime. The runtime hides unselected MCP tools in the agent's session. OpenCode can still start inherited connections and run its plugins. An event reports this gap. [OpenCode 1.x providers](https://opencode.ai/v1/docs/providers/) · [MCP in OpenCode 1.x](https://opencode.ai/v1/docs/mcp-servers/)

References verified on December 16, 2026.
