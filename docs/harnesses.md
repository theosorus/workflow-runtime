# Harnais de la V1

Trois harnais seulement : Claude Code, Codex, OpenCode (D4). Claude Code et OpenCode utilisent leurs SDK (D18). Codex utilise le protocole de son App Server. Le contrat commun (Q4) est décrit dans `architecture.md`, section "Contrat Executor".

Tout ce qui suit a été vérifié le 2026-12-15, sauf mention contraire : versions avec `npm view`, options dans les fichiers `.d.ts` installés, comportement d'OpenCode dans le bundle JavaScript du binaire installé (lu avec `strings`, jamais recopié), essais réels en fin de document.

Revérifié le 2026-12-16 : `npm view` donne toujours 0.3.348 (`latest` et `next`) pour `@anthropic-ai/claude-agent-sdk` et 1.19.6 (`latest`) pour `@opencode-ai/sdk` ; les CLI locaux sont inchangés (`claude` 2.1.348, `opencode` 1.18.31). Les options du Claude Agent SDK utilisées par l'adaptateur ont été relues dans `sdk.d.ts` (`verbatimPrompts`, `permissionPrompts`, `spawnClaudeCodeProcess`, `settings.availableModels`, `effort`, `outputFormat`, `agent`, `tools`, `strictMcpConfig`, `env`). `Options.effort` n'accepte que les cinq niveaux nommés ; l'effort entier n'existe que dans `AgentDefinition`, d'où l'avis `EFFORT_IGNORED`.

## Versions

| Harnais | Paquet | Version installée | Publiée le | CLI local |
| --- | --- | --- | --- | --- |
| Claude Code | `@anthropic-ai/claude-agent-sdk` | 0.3.348 | 2026-12-15 | `claude` 2.1.348 |
| OpenCode | `@opencode-ai/sdk` | 1.19.6 | 2026-11-17 | `opencode` 1.18.31 (Homebrew) |
| Codex | App Server v2 intégré au CLI | | | `codex` 0.172.0 |

- Le Claude Agent SDK embarque son propre binaire Claude Code dans un paquet optionnel par plateforme (`@anthropic-ai/claude-agent-sdk-darwin-arm64`, 327 Mo décompressé) ; l'adaptateur l'utilise par défaut, `pathToClaudeCodeExecutable` permet de prendre un autre binaire. Ses dépendances pairs (`zod` ^4, `@anthropic-ai/sdk` >= 0.93.0, `@modelcontextprotocol/sdk` ^1.29) sont installées par npm : `zod` 4.6.7, `@anthropic-ai/sdk` 1.21.0, `@modelcontextprotocol/sdk` 1.32.2. D'après son README, l'entrée principale les embarque ; l'adaptateur n'en importe que des types.
- `@opencode-ai/sdk` dépend de `cross-spawn` 7.0.6, qui a trois alertes critiques `npm audit`, toutes propres à Windows (injection de commande ou d'argument). L'adaptateur n'utilise pas le lanceur du SDK (il lance `opencode serve` avec `node:child_process`).
- Les deux SDK sont chargés à la demande (`import()` au premier agent) : le runtime démarre sans eux.

### SDK OpenCode 1.19.6 contre CLI 1.18.31

Le client utilisé est `@opencode-ai/sdk/v2` : le client v1 (racine du paquet) n'a ni `format` ni `structured`. Vérification de compatibilité, sans appel de modèle :

- `opencode serve` (1.18.31) sert sa spécification OpenAPI sur `/doc`. Ses 162 chemins sont exactement les 162 URL du client v2, et ses 89 types d'événements sont exactement ceux du SDK.
- Les corps de `POST /session` (`permission`) et `POST /session/{id}/prompt_async` (`format`, `variant`, `model`, `agent`, `tools`) sont identiques des deux côtés ; les champs lus (`AssistantMessage`, `ToolPart`, `StepFinishPart`, `TextPart`) aussi.
- Les tests de `tests/executor/opencode-sdk.test.ts` font passer le vrai client v2 sur un `fetch` simulé : chemins, paramètre `directory`, corps et en-tête d'authentification.
- Revérifié le 2026-12-16 avec un script hors du dépôt : `opencode serve` 1.18.31 lancé en boucle locale, `/doc` lu, puis comparé à `dist/v2/gen/sdk.gen.js` et `dist/v2/gen/types.gen.d.ts`. Résultat identique : 162 chemins des deux côtés, 89 types d'événements des deux côtés, aucun écart.

Sur OpenCode 1.18.31, `GET /session/{id}/message` peut échouer lorsqu’un message utilisateur porte un `format` `json_schema`. L’adaptateur relit alors les messages persistés du plus récent au plus ancien avec `limit=1` et `X-Next-Cursor`. Les pages avec curseur suivent un encodage distinct dans cette version. La dernière réponse est récupérable après une coupure du flux. [Implémentation de la pagination dans OpenCode 1.18.31](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts#L98)

## Ce que chaque SDK permet, et ce que l'adaptateur en fait

| Besoin | Claude Code (Agent SDK) | OpenCode (SDK v2 + serveur) |
| --- | --- | --- |
| Processus | Un `query()` par agent : un processus Claude Code, une session. | Un serveur `opencode serve` par exécuteur (port libre en boucle locale, mot de passe aléatoire `OPENCODE_SERVER_PASSWORD`, authentification basique), ou un serveur existant (`baseUrl`). Une session par agent. |
| Modèle | `Options.model`, alias acceptés (`haiku` a donné `claude-haiku-5-5`). Sans modèle : celui du CLI. | `provider/model` (sinon le runtime refuse l'appel avant de le lancer). Sans modèle : `config.model`, sinon la première entrée valide de la liste récente du TUI (`~/.local/state/opencode/model.json`), sinon le meilleur modèle du premier fournisseur (bundle, `Provider.defaultModel`). |
| Effort | `Options.effort` (`low` à `max`). Un effort entier n'est pas une option : ignoré, avec un avis. | Variante du modèle (`variant`) si le modèle la déclare (`config.providers`, champ `variants`). Sans modèle connu avant l’appel, la variante est ignorée et un avis est émis. |
| Répertoire | `Options.cwd`. | Paramètre `directory` de chaque requête (une instance OpenCode par dossier, worktrees compris). |
| Sortie structurée | Native : `outputFormat: { type: 'json_schema', schema }`, résultat `structured_output`, échec `error_max_structured_output_retries`. | Native : `format: { type: 'json_schema', schema, retryCount }` (2 par défaut d'après le bundle ; l'adaptateur passe 4), résultat `AssistantMessage.structured`, échec `StructuredOutputError`. |
| Écriture (`mode: 'write'`) | `permissionMode: 'acceptEdits'`, comme les agents des workflows de Claude Code. Les réglages de l'utilisateur s'appliquent. | Règles de l'agent OpenCode (par défaut `build`) inchangées. |
| Lecture seule | Restreinte au niveau des outils, sans garantie (voir "Trous connus") : `Options.tools` ne garde que Read, Grep, Glob, WebFetch, WebSearch ; Edit, Write, NotebookEdit, Bash, PowerShell sont aussi dans `disallowedTools` ; `strictMcpConfig` avec `mcpServers: {}` retire tout outil MCP. `permissionMode: 'default'`. | Garantie par les règles de session : `*` refusé, puis read, grep, glob, list, webfetch, websearch permis (sauf si l'agent les désactive lui-même), puis les règles propres de l'agent pour ces outils et pour `external_directory` (ce qui demande une approbation, comme un `.env` ou un dossier externe, est refusé : personne ne peut répondre pendant un run, et OpenCode 1.18.31 termine le tour sans réponse quand une demande est rejetée, lu dans le bundle le 2026-12-17). |
| Listes d'outils | `allow` : `Options.tools` (outils intégrés) et `allowedTools` (pré-approbation) ; une liste vide donne `tools: []` (aucun outil intégré, d'après `sdk.d.ts`) et retire les serveurs MCP ; `deny` : `disallowedTools`. | `allow` : `*` refusé puis les outils listés permis (aucun pour une liste vide) ; `deny` : une règle de refus par outil. |
| Demandes d'approbation | `permissionPrompts: 'none'` refuse les demandes sans interaction. `verbatimPrompts: true` transmet le prompt tel que produit par le script. | `permission.asked` et `permission.v2.asked` reçoivent un refus, `question.asked` aussi ; les outils `question`, `plan_enter`, `plan_exit` sont retirés. |
| Arrêt | `Options.abortController`, puis `Query.close()` et attente de la sortie du sous-processus. Une fin forcée ou non confirmée produit `STOP_UNCONFIRMED`. | `session.abort` envoyé indépendamment du polling. Les appels REST ont un délai de 10 s par défaut. Le runtime demande une preuve d’arrêt et signale `STOP_UNCONFIRMED` si le serveur ne la fournit pas. |
| Usage en direct | `includePartialMessages` : `message_start` et `message_delta` (usage cumulé par message API, dédoublonné par identifiant). | Événements `message.updated` : jetons et coût de chaque message de l'assistant, sous-sessions comprises. |
| Usage final | `result.modelUsage` (tous les appels de modèle, sous-agents compris) et `total_cost_usd`. | Réconciliation du flux et des messages de chaque session par identifiant. La sortie inclut les jetons de raisonnement. Une collecte incomplète produit un avis. |
| Activité | Blocs `text` et `tool_use` des messages de l'assistant, blocs `tool_result` des messages utilisateur ; `parent_tool_use_id` pour les sous-agents. | `message.part.updated` : partie texte terminée, partie outil (en cours, terminée, en erreur), partie `retry` ; `session.status` de type `retry`. |
| Limite d'usage | `rate_limit_event` (`status: 'rejected'`, `resetsAt`), erreur `rate_limit` d'un message, `api_error_status` 429, `api_retry` avec `usage_limit`. | `APIError` de statut 429, avec `Retry-After`. |
| Autres erreurs | `authentication_failed` et voisins, `billing_error`, `model_not_found`, `overloaded`, `server_error`, `max_output_tokens`, `prompt_too_long`. | `ProviderAuthError`, `APIError` (401, 402, 404, 5xx), `ContextOverflowError`, `ContentFilterError`, `MessageOutputLengthError`, `MessageAbortedError`. |
| `agentType` | `Options.agent` (agent des réglages ou des plugins) ; refusé si absent de la liste `agents` du message `init`. | Agent OpenCode (`build`, `plan`, `explore` ou un agent de l'utilisateur) ; refusé s'il n'est pas dans `app.agents`. |
| Endpoint personnalisé | Variables d'environnement : l'option `env` de l'adaptateur s'ajoute à celles du runtime (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`...). Sans option, le processus hérite de l'environnement tel quel ; rien n'est retiré. | Configuration de fournisseur : l'option `config` part dans `OPENCODE_CONFIG_CONTENT`, fusionnée en dernier sur la configuration de l'utilisateur (texte d'aide du bundle), par exemple `provider.<id>.options.baseURL`. L'option `env` s'ajoute à l'environnement du serveur. |
| Authentification | Session du CLI (`claude auth status`, connexion claude.ai) ou `ANTHROPIC_API_KEY`. | Identifiants de `~/.local/share/opencode/auth.json` (`opencode providers list`). |
| MCP, skills | Sélection du profil dans `mcpServers` du SDK. Les skills nommés sont lus par le runtime et ajoutés aux instructions. | Sélection MCP par configuration de serveur et règles de session. Les skills du profil sont ajoutés aux instructions. |

Voir [Profils de harnais](harness-profiles.md) pour les valeurs de configuration, leur portée et les écarts de permissions.

## Modèles et permissions

Avec une liste explicite D5, le runtime vérifie le modèle demandé et transmet la liste au harnais. Claude Code la reçoit dans `settings.availableModels`. OpenCode reçoit le modèle explicite et désactive la délégation par `task`, car celle-ci peut choisir un autre modèle. L’usage final expose les modèles observés quand le harnais les donne. Un résultat dont le harnais signale un modèle hors liste échoue avant d’être rendu au script ou réutilisé. L’autorisation native dépend du profil et de la politique effective du serveur. L’observation finale peut avoir lieu après une dépense. [Réglages de modèles Claude](https://code.claude.com/docs/en/model-config#restrict-model-selection) · [Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript)

Les deux adaptateurs limitent les outils d’un appel en lecture seule. Le journal traite ces appels comme des écrivains potentiels quand le harnais hérite de hooks ou de plugins. Les événements `permission.gap` donnent la raison. [Plugins OpenCode V1](https://opencode.ai/v1/docs/plugins/#from-local-files)

## Trous connus

- **Claude Code.** Les restrictions de lecture seule s’appliquent aux outils de l’agent. Les hooks chargés depuis les réglages peuvent encore écrire. Le runtime signale cette limite avec `permission.gap` et classe l’appel comme écrivain pour D15. L’adaptateur lit `SDKRateLimitInfo.resetsAt` en secondes, par analogie avec `api_retry.usage_limit.resets_at`. [Réglages et hooks du SDK](https://platform.claude.com/cookbook/claude-agent-sdk-01-the-chief-of-staff-agent)
- **OpenCode.** L’impossibilité de lire la page la plus récente produit une erreur `HARNESS`. Si une page plus ancienne manque, les dépenses déjà observées sont conservées et un avis indique que la collecte peut être incomplète. Sans modèle connu, la variante d’effort est ignorée. Le CLI ferme le serveur qu’il a lancé après un arrêt géré, dont `SIGINT` ou `SIGTERM`. Une application qui utilise directement l’adaptateur appelle `close()` pour libérer le serveur. Les outils MCP de l’utilisateur sont retirés en lecture seule et gardés en écriture.
- **Les deux** : la sortie structurée se vérifie de nouveau dans le runtime (ajv). Le nom des outils vient du vocabulaire abstrait du runtime ou du harnais (voir `architecture.md`) ; ce qui ne se traduit pas exactement produit un `permission.gap`.

## Essais réels du 2026-12-15

Scripts : `scripts/smoke-claude-code.ts`, `scripts/smoke-opencode.ts`, `scripts/smoke-opencode-workflow.ts` (`npm run smoke:...`). Chacun vérifie d'abord que le harnais est installé et authentifié, sinon il s'arrête sans rien lancer.

- **Claude Code, un agent** (modèle `haiku`, lecture seule, avec schema) : résultat `{ word: 'pong' }`, modèle `claude-haiku-5-5`, 5,4 s, usage entrée 2, sortie 52, écriture de cache 5 290, coût 0,0011 USD. Activité : l'appel de l'outil de sortie structurée et son résultat, et un avis "proche de la limite d'usage" (`rate_limit_event` `allowed_warning`). Le script tournait dans une session Claude Code : il retire de l'environnement du processus lancé les variables propres à la session englobante (`CLAUDE_CODE_SESSION_ID`, socket de messagerie...).
- **OpenCode, un agent** (modèle par défaut, lecture seule) : OpenCode a choisi `openai/gpt-5.6-terra` (liste récente du TUI, aucun `model` configuré), dont la clé est refusée par OpenAI (401). L'adaptateur rend une erreur `AUTH`, 0 jeton dépensé. Lancé une fois, comme prévu ; non relancé.
- **OpenCode, mini-workflow** (`scripts/fixtures/mini-pipeline.workflow.js` : pipeline de 2 étapes sur 2 items, lecture seule, la 2e étape avec schema), sur `opencode/big-pickle`, modèle gratuit d'OpenCode Zen (coût 0) choisi parce que le modèle par défaut est inutilisable. Les deux premiers essais ont échoué à l'étape 2 et ont mis au jour deux défauts, corrigés : la liste des messages illisible (ci-dessus), puis l'outil `StructuredOutput` d'OpenCode retiré par la règle `*` de la lecture seule (il est ajouté après la résolution des outils puis filtré par les règles de session ; il est désormais permis explicitement). Troisième essai : 4 agents réussis en 7,9 s, résultat `[{ word: 'grapple', letters: 7 }, { word: 'giver', letters: 5 }]`, usage entrée 65 355, sortie 353, coût 0 ; l'étape 2 de `river` a fini avant celle d'`apple`. Reprise à l'identique : génération 1, 4 agents sur 4 servis depuis le journal, 15 ms, 0 jeton, même résultat.

Le 2026-12-16, après la revue, le mini-workflow sur `opencode/big-pickle` a de nouveau exécuté les quatre agents pour 0 USD. La reprise a rendu le même résultat avec quatre réponses en cache et zéro jeton.

Le 2026-12-16 vers 02 h 45, les trois essais ont été relancés une fois chacun sur le code courant (`npm run build`, puis `node scripts/<essai>.ts`, Node 26.6.0) :

- **Claude Code, un agent** (`haiku`, lecture seule, avec schema) : `{ word: 'pong' }`, modèle `claude-haiku-5-5` (aussi dans `observedModels`), 3,3 s, usage entrée 2, sortie 153, écriture de cache 5 268, coût 0,00113 USD. Événements : un `permission.gap` `read-only` (hooks), deux `agent.usage` en direct, l'appel de l'outil de sortie structurée et son résultat, l'avis `USAGE_LIMIT_WARNING`.
- **OpenCode, un agent** (modèle par défaut, lecture seule) : OpenCode a de nouveau choisi `openai/gpt-5.6-terra`, et la clé est toujours refusée (erreur `AUTH`, 0 jeton). La liste récente du TUI commence désormais par `deepseek/deepseek-v4-flash` puis `mistral/mistral-medium-latest`, mais ces deux modèles ne figurent pas dans les listes de leurs fournisseurs (`opencode models deepseek`, `opencode models mistral`). Le choix confirme la règle "première entrée valide de la liste récente" décrite plus haut.
- **OpenCode, mini-workflow** sur `opencode/big-pickle` : 4 agents réussis en 11,4 s, résultat `[{ word: 'grapple', letters: 7 }, { word: 'quiver', letters: 6 }]`, usage entrée 65 592, sortie 519, lecture de cache 85, coût 0. Activité : 2 textes, 2 appels d'outil et leurs résultats, 14 `agent.usage`. Reprise à l'identique : génération 1, 4 agents sur 4 servis depuis le journal, 24 ms, 0 jeton, même résultat. Aucun processus `opencode serve` ni Claude Code ne restait après les essais.

## Codex

Le 2026-12-16, l’adaptateur a été vérifié avec les types v2 générés par `codex` 0.172.0. Il démarre `codex app-server` sur stdio et ouvre un thread par tentative dans le répertoire de l’agent, worktree compris. L’App Server livre les mises à jour d’usage pendant le tour et confirme son interruption. Le SDK TypeScript 0.177.4 livre l’usage via `turn.completed`. [Protocole App Server](https://learn.chatgpt.com/docs/app-server) · [Événements du SDK TypeScript](https://github.com/openai/codex/blob/rust-v0.177.4/sdk/typescript/src/events.ts)

- `model` est transmis au thread et les niveaux d’effort nommés au tour. Avec une liste de modèles autorisés, l’adaptateur compare le modèle renvoyé avant de lancer le tour et l’interrompt si Codex annonce un modèle non autorisé. Un budget ou une liste de modèles impose de désactiver la délégation. L’adaptateur vérifie la configuration effective du thread avant `turn/start`. Dans les autres runs, une délégation déclenche `USAGE_INCOMPLETE`, car les sous-agents comptabilisent leur usage séparément. [Protocole App Server](https://learn.chatgpt.com/docs/app-server) · [Configuration Codex](https://learn.chatgpt.com/docs/config-file/config-reference)
- Le runtime applique `read-only` ou `workspace-write` et la politique d’approbation `never`. Le sandbox en lecture seule couvre les outils locaux de Codex. Les hooks et les outils MCP configurés peuvent encore avoir des effets de bord, donc un tel appel émet `permission.gap` et compte comme écrivain pour D15. Les listes d’outils par agent produisent également un `permission.gap`. [Protocole App Server](https://learn.chatgpt.com/docs/app-server) · [Hooks Codex](https://learn.chatgpt.com/docs/hooks)
- Les schémas simples qui respectent les limites de Structured Outputs sont envoyés via `outputSchema`. Si le fournisseur refuse ce format avant l’inférence, le runtime contrôle le budget puis réessaie avec la consigne JSON et la validation locale. Ajv valide toutes les réponses structurées. `thread/tokenUsage/updated` alimente le budget avec l’usage du thread, y compris le raisonnement dans les jetons de sortie. [Protocole App Server](https://learn.chatgpt.com/docs/app-server) · [Limites de Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs#objects-have-limitations-on-nesting-depth-and-size)
- L’adaptateur charge le profil local de Codex. Pour un fournisseur personnalisé, utilise la configuration de Codex ou passe les variables d’environnement nécessaires dans `CodexExecutor({ env })`. [Configuration Codex](https://learn.chatgpt.com/docs/config-file/config-reference)

L’essai hors ligne avec le vrai binaire a ouvert un thread et confirmé l’interruption d’un tour. Les tests du runtime simulent le protocole sur stdio pour vérifier le résultat, l’activité, les permissions, la comptabilité et la perte de connexion.

## Hors V1

Aucun autre harnais pour l'instant. Pour mémoire, `@fish59fish/dynamic-workflows` gère aussi Pi.
