# Architecture du runtime

Au 2026-12-16, le noyau, le journal persistant D15 et les adaptateurs Claude Code, OpenCode et Codex ont passé une revue adverse ; ses corrections sont décrites dans les sections concernées. Le contrat `Executor` décrit ci-dessous correspond à leur implémentation (Q4). Les décisions vivent dans `decisions.md`, le comportement visé dans `claude-code-compat.md` et les capacités des adaptateurs dans `harnesses.md`.

## Vue d'ensemble

```
script .js ──> script/ (analyse, meta, contrôles statiques)
                 │
                 v
run.ts (runWorkflow) ──> runtime/ (RunContext partagé, portées, plafonds, budget)
                 │                │
                 v                v
               vm/ (royaume du script)   executor/ (contrat, registre, autorisations D5,
                 │    hooks agent,        permissions D6, adaptateurs Claude Code,
                 │    parallel, ...       OpenCode et Codex, FakeExecutor)
                 └──── pont hôte ──────────────┘
                                  │
                       journal/ (D15 : fichier dw-journal/1, reprise)
                       events/  (flux typé, horodaté côté hôte)
```

Le script ne voit que des objets de son propre royaume `node:vm`. Tout le reste (ordonnancement, exécuteurs, journal, événements) vit côté hôte et ne communique avec le script que par un pont étroit.

## Modules

| Dossier | Rôle |
| --- | --- |
| `src/script/` | `load.ts` analyse le script avec acorn, extrait `export const meta`, refuse `import`, `import()`, `import.meta`, `require()` et les autres exports, détecte `Date.now`, `Math.random`, `Date()` et `new Date()` sans argument. Toutes les erreurs sortent ensemble dans une `ScriptLoadError` avec ligne et colonne. `meta.ts` évalue le littéral pur et vérifie les champs. |
| `src/vm/` | `bootstrap.ts` : code exécuté dans chaque contexte avant le script (hooks, cales de déterminisme, copie des valeurs). `sandbox.ts` : création du contexte, compilation du corps dans une fonction async, appel des fonctions du script. `marshal.ts` : copie des valeurs du script vers l'hôte. |
| `src/runtime/` | `context.ts` : `RunContext`, l'état partagé par un run et ses sous-workflows. `agent.ts` : chemin complet d'un appel `agent()`. `combinators.ts` : `parallel()` et `pipeline()`. `workflow.ts` : exécution d'un script, pont hôte, `workflow()`. `scope.ts` : portées et `AsyncLocalStorage`. `options.ts`, `schema.ts`, `semaphore.ts`, `worktree.ts`, `hash.ts`. |
| `src/executor/` | Contrat `Executor` (`types.ts`), registre, configuration des exécuteurs et modèles autorisés (`authorization.ts`, D5), trous de permissions, `canWrite` et `planCall` (`permissions.ts`, D6), vocabulaire abstrait des outils (`tools.ts`), adaptateur Claude Code (`claude-code.ts`), adaptateur OpenCode (`opencode.ts`, et `opencode-api.ts` pour le serveur et le client du SDK), adaptateur Codex (`codex.ts`, et `codex-api.ts` pour l'App Server), `FakeExecutor` (`fake.ts`). |
| `src/journal/` | Interface `Journal` appelée par `agent()` (`types.ts`). `NoReuseJournal` : en mémoire, ne réutilise rien (défaut sans `journalDir`). `FileJournal` (`file-journal.ts`) : fichier `<journalDir>/<runId>/journal.jsonl`, verrou, reprise. `format.ts` : lignes du format `dw-journal/1`, lecture tolérante à une dernière ligne coupée, repli des générations. `writer.ts` : écriture append puis fsync par lots. `scheduler.ts` : la règle D15 à la reprise. |
| `src/events/` | Types des événements et émetteur (`RunEventEmitter`). |
| `src/telemetry/` | Traces OpenTelemetry (D25), actives quand `DW_TRACES_ENDPOINT` est défini. `otlp.ts` : encodage protobuf d’une requête d’export OTLP. `tracer.ts` : lots, envoi et identifiants. `run-trace.ts` : des événements et des tentatives d’un run aux spans OpenInference. |
| `src/i18n/` | Langue courante, catalogues typés fr/en, pluriels et descripteurs localisés additifs. Contrat public : [i18n.md](i18n.md), décision D23. |
| `src/run.ts` | API publique `runWorkflow()`. |
| `src/cli.ts`, `src/cli/` | Commande `dw` (`run`, `resume`, `runs`, `inspect`, `check`, `graph`, `init`, `demo`, `studio`), vues humaines, sortie JSON et NDJSON, Studio plein écran. Usage : README. |
| `scripts/` | Essais réels contre les harnais installés (`smoke-*.ts`) et banc d’essai du Builder (`eval-builder.ts`, cas dans `builder-evals.json`), lancés sur `dist/` après `npm run build`. Pas des tests : ils dépensent des jetons. |

## Langue et diagnostics

Le CLI résout `--lang`, puis `DW_LANG`, puis `fr` ; l’API utilise `locale`, avec `fr` par défaut. `AsyncLocalStorage` propage la langue aux chargements, au run et aux vues sans variable globale de traduction. Les catalogues fr/en ont les mêmes clés et placeholders. Les messages primaires sont localisés sans modifier `message`, et les textes fournisseur/script/utilisateur gardent leur `origin`.

Les descripteurs optionnels voyagent dans les événements, les résultats et `dw-journal/1`. `runs` et `inspect` peuvent les retranscrire dans une autre langue. La langue est exclue des empreintes de plan et d’appel ; la VM ne reçoit que les champs d’erreur canoniques. `DW_LANG` est retiré des copies d’environnement des harnais. Voir [i18n.md](i18n.md) pour le contrat public et les replis.

## Chemin d'un appel `agent(prompt, opts)`

1. **Dans le script.** Le hook `agent` est une fonction du royaume du script. Il crée une promesse de ce royaume et appelle `bridge.agent(prompt, opts, ok, fail)`, une fonction hôte qu'aucun code du script ne peut atteindre (elle n'existe que dans une fermeture).
2. **Portée.** Le pont lit la portée courante dans l'`AsyncLocalStorage`, de façon synchrone : l'ordre des appels dans une portée est l'ordre du script.
3. **Validation**, toujours synchrone : prompt de type chaîne, options copiées côté hôte (`toHost`) puis validées. Les options de Claude Code gardent leur sens ; une clé inconnue au premier niveau est ignorée ; une clé inconnue sous `dw` est une erreur.
4. **Exécuteur et autorisations.** `dw.executor` (ou son alias `dw.harness`, D21), sinon l'exécuteur par défaut. Les options `dw` littérales ont déjà été vérifiées au chargement (`src/script/dw-options.ts`). Exécuteur inconnu, désactivé ou modèle refusé (D5) : exception, avant tout lancement. `agentType` sur un exécuteur sans la capacité : exception de capacité. Schema compilé par ajv ; schema invalide : exception. Puis `executor.plan()` : l'exécuteur traduit les permissions (trous, garantie de lecture seule) et peut refuser l'appel (modèle mal formé pour OpenCode...) : exception `CAPABILITY`, toujours avant le journal.
5. **Plafond d'agents** (1 000 par défaut), puis le compteur est incrémenté. Le budget n'est pas vérifié ici, pour qu'un résultat en cache reste servi une fois le seuil atteint (étape 8).
6. **Identité.** Hash sha256 du contenu canonique (prompt, exécuteur, version de protocole, modèle effectif, effort, schema, isolation, agentType, permissions), index local, slot, numéro d'occurrence dans la portée. Mise à jour de la règle "racy" de la portée. `freshInputs` : un nouveau résultat (différent de celui enregistré) a-t-il atteint la lignée de l'appel ?
7. **Journal.** `journal.begin(call)` reçoit l'identité, le chemin, la slot, `canWrite`, `freshInputs` et le contenu. Réponse `hit` : le résultat enregistré est rendu sans lancer d'agent (événement `agent.cached` avec la référence de l'appel d'origine). Réponse `live` : on continue, avec la raison de la relance sur un run repris. À la reprise, `begin` peut attendre (voir "Journal et reprise").
8. **Concurrence et budget.** Sémaphore FIFO partagé par tout le run, sous-workflows compris. Une fois la place obtenue, le budget est vérifié (d'autres agents ont pu le dépenser pendant l'attente), puis de nouveau juste avant le lancement et avant chaque nouvelle tentative de sortie structurée. Le seuil porte sur les jetons de sortie dépensés pendant cette exécution. Un appel refusé pour le budget lève `WorkflowBudgetExceededError` ; il a déjà sa place dans le compteur d'agents et dans `agents`, avec `agent.error`. Un appel `live` compte comme "occupé" pour le journal jusqu'à l'enregistrement de son résultat.
9. **Worktree** si `isolation: 'worktree'` : création sérialisée, `cwd` de l'agent placé dans le worktree.
10. **Permissions et démarrage.** Un événement `permission.gap` par trou que `plan()` a trouvé (lecture seule non garantie, outil sans équivalent, traduction inexacte), avec les outils concernés. Puis `journal.start(call)` : la ligne `started` est sur disque (fsync) avant que l'agent puisse avoir le moindre effet ; un échec arrête le run (`JOURNAL_IO`). Puis `agent.start`, avec la raison de la relance sur un run repris.
11. **Exécution.** `executor.run(request, ctx)`. Pendant l'exécution, `ctx.onActivity` produit des événements `agent.activity` et `ctx.onUsage` (usage cumulé de la tentative) des événements `agent.usage` ; cet usage compte tout de suite dans l'usage de l'agent et du run, donc dans `budget.spent()`, puis l'usage final du résultat le remplace. Sans schema : le texte. Avec schema et sortie structurée native : l'objet, revalidé ; invalide ou absent : exception. Sans sortie native : le prompt reçoit le schema, la réponse est extraite (texte entier, bloc de code, ou accolades extrêmes) et validée ; en cas d'échec, nouvel appel avec le message d'erreur et la réponse précédente, 5 échecs au plus, puis exception. L'usage de chaque tentative compte dans le budget.
12. **Fin.** Worktree supprimé s'il est resté propre, place rendue, `agent.end` ou `agent.error` (avec le modèle réellement utilisé et la session du harnais quand l'exécuteur les donne), `journal.record(call, outcome)`. Si le run s'est arrêté pendant l'appel et que l'appel n'a pas abouti, l'issue est marquée `interrupted` : le journal n'écrit pas de résultat, et une reprise verra l'appel comme inachevé. Statut `skipped` ou erreur terminale : `null`. Erreurs de capacité, de sortie structurée, de budget après attente, de worktree : exception.
13. **Retour dans le script.** Le pont appelle `ok(valeur)` ; le code du royaume recopie la valeur avec ses propres constructeurs avant de résoudre la promesse.

`parallel()` et `pipeline()` suivent le même schéma : vérifications dans l'ordre de Claude Code (tableau, plafond de 4 096, vide, plafond d'agents, type des fonctions), ouverture d'une portée par branche, par item et par étape, puis appel des fonctions du script par le pont. Le budget n'est pas vérifié à l'entrée (écart avec Claude Code, voir la fin du document) : chaque agent le vérifie, et un agent refusé devient `null` avec la ligne de synthèse.

## Le royaume du script

D17 : `node:vm` assure le déterminisme, pas la sécurité. Les règles suivent quand même l'exigence "aucun objet hôte ne fuit", parce qu'un objet hôte donnerait accès au vrai `Date` ou à `process` par son constructeur.

- Le contexte est créé avec `vm.constants.DONT_CONTEXTIFY` (Node 22.8 et plus) : l'objet global appartient au nouveau royaume. Sinon, un objet sans prototype sert de bac à sable.
- Le corps est compilé comme `(async function () {"use strict"; ... })`, avec `lineOffset: -1` : `await` et `return` au niveau racine marchent et les numéros de ligne restent ceux du fichier. Le mot `export` de la déclaration de `meta` est remplacé par des espaces ; `meta` reste lisible comme constante.
- Globaux ajoutés aux intrinsics : `agent`, `parallel`, `pipeline`, `workflow`, `phase`, `log`, `args`, `budget`, `console`. Pas de `require`, `process`, timers, `fetch`, `structuredClone`.
- Toute valeur venue de l'hôte (args, résultats d'agents, résultats de sous-workflows, hits du journal) est recréée dans le royaume par une fonction du bootstrap, qui utilise des intrinsics capturés avant l'exécution du script. Les promesses rendues au script sont créées dans le royaume. Le pont ne lève jamais d'exception vers le script : les erreurs arrivent sous forme de descripteurs (`name`, `message`, `code`, type) et deviennent des `Error`, `TypeError` ou `RangeError` du royaume.
- L'hôte n'attend jamais (`await`) une valeur du script : un thenable écrit par le script recevrait des fonctions hôtes. Le bootstrap fournit `invoke` et `settle`, qui appellent la fonction du script, attendent dans le royaume, et rapportent le résultat par un rappel.
- Déterminisme : `Date` est remplacé par une fonction qui lève sans argument ou appelée sans `new`, délègue sinon au vrai `Date` par `Reflect.construct`, et partage son prototype ; `Date.prototype.constructor` pointe sur le remplaçant, donc le vrai `Date` est inatteignable. `Date.now`, `Math.random`, `Intl.DateTimeFormat#format()` et `#formatToParts()` sans date, et `Temporal.Now` s'il existe, lèvent avec un message qui renvoie vers `args`. `Atomics.wait()` et `Atomics.waitAsync()` lèvent aussi : leur délai est la seule minuterie des intrinsics (un script pourrait mettre un agent en course contre l'horloge), et `Atomics.wait()` bloquerait la boucle d'événements de l'hôte.
- Restent hors des cales, parce qu'ils ne lisent ni l'horloge ni l'aléa : le ramasse-miettes (`WeakRef`, `FinalizationRegistry`), le fuseau horaire et la locale de l'hôte (méthodes locales de `Date`, `Intl` sans option explicite).
- `console.*` et `log()` formatent leurs arguments dans le royaume (chaîne telle quelle, sinon JSON, sinon `String`) : `util.inspect` côté hôte aurait appelé des méthodes du script avec des objets hôtes.
- Chaque sous-workflow a son propre royaume.

## Portées, identité et règle "racy" (D15)

Une portée est une place dans la structure du script. La racine a le chemin vide. Chaque branche de `parallel()` (`par0[1]`), chaque item (`pipe0[2]`) et chaque étape (`pipe0[2].s1`) de `pipeline()`, chaque `workflow()` enfant (`wf0`) ouvre une portée. Les compteurs sont tenus par sorte (agents, `par`, `pipe`, `wf`) : ajouter un `agent()` ne renomme pas les `pipeline()` qui suivent.

Chaque appel connaît son chemin (`pipe0[2].s1`), son index local, sa slot (`pipe0[2].s1/a0`) et son numéro d'occurrence parmi les appels de même contenu dans la portée. L'identité est `chemin|hash#occurrence`. Elle ne dépend pas des temps de réponse (testé).

La portée courante suit les `await` grâce à `AsyncLocalStorage`, y compris dans le royaume du script : vérifié sur Node 26.6.0.

Règle "racy", reprise de `research/q3-journal/journal-sim.mjs` : un compteur d'époque augmente à chaque fin d'agent ; quand une opération part alors qu'une autre opération de la même portée est en vol et que l'époque a changé depuis le dernier départ dans cette portée, la portée est marquée "racy" (son ordre dépend des temps de réponse). La simulation l'applique aux appels d'agent ; le runtime l'applique aussi aux appels `parallel()`, `pipeline()` et `workflow()`, qui comptent "en vol" jusqu'à leur fin : sinon leurs identifiants (`par0`, `par1`) pourraient s'échanger d'un run à l'autre sans que rien ne le signale. La liste sort dans une ligne `racy` du journal dès qu'elle change, dans `journal.end()` et dans le résultat du run (`racyScopes`). `parallel()`, `pipeline()` et `Promise.all` lancé d'un coup ne sont pas "racy". Une `pipeline()` laissée en vol pendant que la même portée enchaîne des `agent()` l'est : c'est de la concurrence écrite à la main.

Entrées nouvelles (`freshInputs`), pour distinguer à la reprise "l'appel a été modifié" de "son entrée a changé" : quand un appel relancé rend un résultat différent de celui enregistré, sa portée est marquée. Les appels émis ensuite dans cette portée, en dessous, et dans les étapes suivantes du même item de pipeline ont des entrées nouvelles ; une `parallel()`, `pipeline()` ou un `workflow()` qui contient un tel résultat marque la portée appelante quand il se termine. C'est une heuristique pour l'affichage, pas un suivi des données.

## Exécuteurs, autorisations et permissions

### Contrat Executor (Q4)

Écrit avec les deux premiers adaptateurs (Claude Code et OpenCode), comme le proposait Q4, puis éprouvé par un troisième (Codex) sans changer de forme. Ce qui suit décrit le contrat implémenté dans `src/executor/types.ts` au 2026-12-16. Ce n'est pas une décision : à valider avant de l'inscrire dans `decisions.md`.

```ts
interface Executor {
  readonly id: string;
  readonly protocolVersion: string;          // entre dans l'identité d'un appel (D15)
  readonly capabilities: ExecutorCapabilities;
  plan?(input: CallPlanInput): CallPlan;     // synchrone, avant le journal ; lève pour refuser
  matchesModel?(allowed: string, observed: string): boolean; // alias autorisé contre modèle observé
  run(request: AgentRequest, ctx: ExecutorContext): Promise<AgentResult>;
  close?(): Promise<void>;                   // appelé par le propriétaire de l'exécuteur, jamais par le runtime
}
```

**Capacités.** Chaque adaptateur déclare ce qu'il fait vraiment, pas ce que le harnais permettrait en théorie.

| Capacité | Sens | Claude Code | OpenCode | Codex |
| --- | --- | --- | --- | --- |
| `structuredOutput` | `native` : le harnais valide et relance lui-même ; `none` : le runtime valide et relance | `native` | `native` | `none` |
| `enforceReadOnly` | le harnais garantit qu'un agent n'écrit rien | `false` | `false` | `false` |
| `toolLists` | le harnais applique les listes `allow` et `deny` | `true` | `true` | `false` |
| `streamingUsage` | l'usage arrive pendant l'agent (`ctx.onUsage`) | `true` | `true` | `true` |
| `cancel` | un agent en cours s'arrête quand le signal du run est levé | `true` | `true` | `true` |
| `mcp`, `skills` | le runtime peut donner à un agent des serveurs MCP ou des skills de son choix | `false` | `false` | `false` |
| `agentType` | le harnais résout `agentType` | `true` | `true` | `false` |

`enforceReadOnly` vaut `false` pour les trois : chaque adaptateur restreint les outils du modèle en lecture seule, mais les hooks (Claude Code, Codex), les plugins (OpenCode) et les serveurs MCP configurés (Codex) tournent hors de ces règles. Un agent en `mode: 'read-only'` reçoit donc les restrictions, un `permission.gap` de type `read-only`, et compte comme écrivain pour le journal (D15). `mcp` et `skills` valent `false` parce qu'aucune option de `agent()` ne les porte encore ; les harnais chargent ceux de l'utilisateur.

**Vérification avant le lancement (D5, D6).** Dans cet ordre, toujours avant le journal et avant tout lancement :

1. exécuteur absent (`NO_EXECUTOR`) ou inconnu (`UNKNOWN_EXECUTOR`) ; exécuteur désactivé ou modèle hors de la liste D5 (`NOT_AUTHORIZED`) ;
2. `agentType` sur un exécuteur sans la capacité : exception `CAPABILITY` ;
3. schema invalide : exception ;
4. `plan(input)` : l'exécuteur traduit les permissions et peut refuser l'appel en levant (modèle qui n'est pas `fournisseur/modèle` pour OpenCode, appel sans modèle explicite sous une liste D5 pour Codex...) ; une erreur qui n'est pas une `WorkflowError` devient `CAPABILITY`. Sans `plan()`, les trous et `readOnly` se déduisent des capacités (`permissionGaps`, `canWrite`).

`plan()` reçoit les permissions, le modèle effectif, la liste D5 (`allowedModels`), l'effort, l'`agentType` et le schema. Il rend `{ gaps, readOnly }`. Chaque trou devient un événement `permission.gap` (avec `tools` s'il concerne certains outils), émis avant `agent.start`. `readOnly` décide de `canWrite` pour le journal, et seulement pour un appel en `mode: 'read-only'`.

**`run(request, ctx)`.** Une tentative d'un agent.

- `request` : `prompt` ; `model` ; `allowedModels`, la liste D5 explicite, que l'adaptateur fait appliquer par le harnais quand il le peut (`settings.availableModels` pour Claude Code ; délégation `task` refusée pour OpenCode ; modèle du thread vérifié avant le tour pour Codex) ; `budget`, le plafond du run s'il y en a un (Codex désactive alors la délégation, dont l'usage lui échappe) ; `effort` ; `cwd` (dossier du run ou worktree) ; `schema`, absent quand le runtime retombe sur la validation locale ; `permissions` ; `agentType` ; `label` ; `phase` ; `signal`, le signal d'arrêt du run.
- `ctx` : `runId`, `callId`, `attempt` (1, puis 2, 3... quand le runtime relance pour un schema non respecté), `path` (chemin de la portée), et deux rappels ignorés une fois `run()` terminé :
  - `onActivity(activity)` : `text`, `tool-call` (`id`, `tool`, `input`), `tool-result` (`id`, `tool`, `ok`, `output`), `notice` (`level`, `message`, `code`). `parent` désigne un sous-agent. Le runtime coupe les textes au-delà de 4 000 caractères et en fait des événements `agent.activity`, non journalisés.
  - `onUsage(usage)` : usage cumulé de la tentative. Compté tout de suite dans l'usage de l'agent, du run et dans `budget.spent()`, puis remplacé par `AgentResult.usage`.

**`AgentResult`.**

- `status` : `ok`, `skipped` ou `error`.
- `text`, et `structured` pour une sortie structurée native, toujours revalidée par ajv.
- `usage` : `input` hors cache, `output` raisonnement compris (c'est ce que compte le budget), `cacheRead`, `cacheWrite`, `costUsd` quand le harnais le donne.
- `model` : le modèle réellement utilisé, dans le nommage du harnais.
- `observedModels` : les modèles vus dans l'usage du harnais, sous-agents compris. Avec une liste D5, le runtime les compare à la liste (avec `matchesModel`, qui accepte par exemple `claude-haiku-5-5` pour l'alias `haiku`) ; un modèle hors liste fait lever l'appel (`NOT_AUTHORIZED`) : le résultat n'est ni rendu au script ni réutilisable à la reprise.
- `session` : session ou transcript du harnais, gardé dans le journal.
- `error` : `message`, `code`, `retryable` (une nouvelle tentative plus tard peut réussir), `resetsAt` (fin d'une limite d'usage, en ms depuis l'epoch).

**Codes d'erreur** (`AGENT_ERROR_CODES`). Leur effet dans le script :

| Code | Sens | Effet |
| --- | --- | --- |
| `CAPABILITY` | l'exécuteur ne peut pas honorer la demande (agent inconnu...) | exception |
| `STRUCTURED_OUTPUT` | pas de sortie conforme au schema après les relances du harnais | exception |
| `STOP_UNCONFIRMED` | le harnais ne confirme pas qu'un appel en vol s'est arrêté | exception, le run échoue ; le worktree est gardé |
| `OUTPUT_SCHEMA_REJECTED` | un format natif optionnel a été refusé avant l'inférence | nouvelle tentative avec la consigne JSON seule et la validation locale |
| `USAGE_LIMIT` | limite d'usage ou de débit du fournisseur, distinguée des autres erreurs | `null`, `retryable: true`, `resetsAt` si le harnais le donne |
| `AUTH`, `BILLING`, `MODEL`, `PROVIDER`, `CONTEXT`, `CONTENT_FILTER`, `OUTPUT_LENGTH`, `MAX_TURNS`, `HARNESS`, `ABORTED`, `AGENT_ERROR` | identifiants refusés, facturation, modèle inconnu, panne du fournisseur, contexte dépassé, filtre de contenu, limite de sortie, limite de tours, harnais introuvable ou hors protocole, arrêt, autre | `null` |

`agent.error` porte `retryable` et `resetsAt`. Un exécuteur qui lève ou rend un résultat mal formé produit une erreur terminale (`null`), pas un plantage du run.

**Ajouts par rapport au contrat de l'étape 1** : `plan()`, `matchesModel()`, `close()`, `ctx.onActivity`, `ctx.onUsage`, `AgentRequest.allowedModels` et `budget`, `AgentResult.model`, `observedModels` et `session`, `AgentError.retryable` et `resetsAt`, les codes d'erreur. Tous les champs ajoutés sont optionnels : les tests de l'étape 1 n'ont pas changé, et `FakeExecutor` sait simuler l'activité, l'usage en direct, `plan()`, le modèle et la session. `tests/runtime/executor-contract.test.ts` vérifie le contrat côté runtime ; `tests/executor/` vérifie chaque adaptateur sur un SDK ou un protocole simulé.

**Pas dans le contrat**, malgré la proposition de Q4 : les serveurs MCP et les skills demandés par le script (aucune option de `agent()` ne les porte encore), et le budget par agent (Q11, Q12). Q4 proposait aussi de refuser au chargement un script qui demande ce qu'un harnais ne sait pas faire. Les options d'un appel sont des valeurs calculées pendant le run, donc la vérification se fait à chaque appel, avant le journal et avant tout lancement. Seules les options `dw` littérales sont aussi vérifiées au chargement (D21).

### Vocabulaire des outils (D6)

`dw.permissions.tools.allow` et `deny` prennent des noms abstraits, sans casse (une liste `allow` vide n'accorde aucun outil) : `read`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `edit`, `write`, `bash`, `task` (sous-agents), `todo`, `skill`, `notebook` (`todowrite`, `agent` et `notebookedit` en sont des alias). Les six premiers sont les outils de lecture : un agent en lecture seule reçoit ceux-là, et seulement ceux-là, sur un harnais qui sait l'imposer. Tout autre nom est passé tel quel au harnais (outil MCP, outil propre).

Règles communes aux deux adaptateurs :

- un `deny` l'emporte sur un `allow` ;
- en lecture seule, un outil d'écriture ou un nom natif (dont on ne sait pas s'il écrit) n'est pas accordé, et le trou est signalé ;
- un outil permis qui n'existe pas dans le harnais est signalé ; un outil refusé qui n'existe pas l'est déjà ;
- une traduction inexacte est signalée (OpenCode règle `edit`, `write` et `apply_patch` d'un bloc).

### Adaptateurs

Le runtime expose `ClaudeCodeExecutor` (`claude-code`), `CodexExecutor` (`codex`) et `OpenCodeExecutor` (`opencode`). Les garanties et les essais de chaque harnais sont décrits dans [harnesses.md](harnesses.md).

- Claude Code : un `query()` du Claude Agent SDK par agent ; écriture en `acceptEdits` ; lecture seule par la liste des outils intégrés et sans MCP ; sortie structurée native ; usage en direct par les événements de flux ; arrêt par `AbortController`.
- Codex ouvre un tour par tentative via l’App Server sur stdio. Il relaie l’usage cumulé pendant le tour et attend l’événement terminal lors d’une interruption. Il applique le sandbox de Codex et signale les limites de la lecture seule et des listes d’outils. Le runtime valide les sorties JSON et relance si nécessaire.
- OpenCode : un serveur `opencode serve` par exécuteur (ou un serveur donné), une session par agent avec ses règles de permission ; lecture seule par une règle `*` refusée puis les outils de lecture permis ; sortie structurée native ; usage en direct par `message.updated` ; fin détectée par les événements et, en secours, par sondage ; demandes d'approbation refusées ; arrêt par `session.abort`.
- Endpoints personnalisés : option `env` (ajoutée à l'environnement, rien n'est retiré) pour les deux, option `config` (configuration de fournisseur) pour OpenCode.

Autorisations (D5) : `{ executors: { [id]: { enabled, models: '*' | string[], defaultModel? } } }`. Sans configuration, tout exécuteur enregistré est permis. Avec une configuration, un exécuteur absent est refusé. Un agent sans `model` sur un exécuteur à liste de modèles reçoit `defaultModel`, ou est refusé : le modèle par défaut du harnais n'est pas connu pour être dans la liste. Pour OpenCode, les modèles s'écrivent `fournisseur/modèle`.

Permissions (D6) : `dw.permissions = { mode, tools? }`, `mode: 'write'` par défaut. Ce que l'exécuteur ne sait pas appliquer produit un événement `permission.gap` ; l'agent tourne quand même. Un agent `read-only` sur un exécuteur qui ne garantit pas la lecture seule compte comme écrivain pour le journal (`canWrite: true`).

`FakeExecutor` : réponses scriptées par une fonction (texte, objet structuré, statut, usage, latence, exception, activité, usage en direct, modèle, session), `plan()` optionnel, latence par défaut, usage par défaut, journal des appels (`calls`, avec ordre et horodatage), mesure de la concurrence (`maxInFlight`), respect du signal d'arrêt. Sans réponse scriptée : `fake: <label>`, et avec un schema le plus petit objet qu'il accepte.

## Journal et reprise

### Interface

`Journal` est asynchrone. `open(run)` prend le verrou et écrit l’en-tête avant le script. `begin(call)` décide entre `hit` (résultat en cache) et `live` (appel réel). `start(call)` rend le démarrage durable et `record(call, outcome)` enregistre l’issue de l’appel. `racy(path)` marque une portée dont l’ordre dépend du minutage. `end(summary)` clôt le journal après le nettoyage des appels. Seuls `begin`, `record` et `end` sont obligatoires.

Choix du journal par `runWorkflow` : `journal` (une instance), ou `journalDir` (un `FileJournal` est créé), sinon `NoReuseJournal`. `resumeFrom: runId` demande `journalDir`.

### Le fichier `dw-journal/1`

Le dossier `<journalDir>/<runId>/` contient `journal.jsonl`, sa sauvegarde `journal.jsonl.bak` et les enregistrements de verrou dans `locks/`. Le dossier est créé en 0700 et les fichiers en 0600, car le journal contient les prompts et les résultats complets. Le `runId` devient le nom du dossier, avec un maximum de 128 caractères parmi les lettres, chiffres, `_`, `-` et `.`.

Une ligne JSON par enregistrement, en ajout seulement :

| Ligne | Contenu |
| --- | --- |
| `generation` | En-tête : `format: "dw-journal/1"`, `runId`, numéro de génération, `workflow` (meta.name), `scriptHash` (sha256 du script) ; pour une reprise, `resumeOf: { generation, entries }` (nombre d'appels réutilisables vus au départ, revérifié à la lecture). |
| `started` | Un appel lancé : `seq` (ordre de démarrage dans la génération), `callId`, identité (`key`, `contentHash`, `occurrence`), chemin lisible (`path`, par exemple `pipe0[2].s1`), `slot`, `canWrite`, `label`, `phase`, contenu complet. Écrite et synchronisée avant le lancement. |
| `result` | Fin d'un appel : `seq`, `key`, `status` (`ok`, `skipped`, `error`), `value`, `usage`, `attempts`, `error`. Absente si l'appel a été interrompu par l'arrêt du run. |
| `racy` | Une portée dont l'ordre dépend des temps de réponse. |
| `hit`, `barrier`, `removed` | Décisions d'une reprise : appel enregistré servi depuis le journal, barrière posée (avec la raison et l'écrivain qui la pose), appel déclaré retiré. `rank` désigne l'appel parmi ceux que la génération pouvait réutiliser. |
| `end` | Statut du run, `error` (`code`, `message`, `line`) pour un run échoué, `durationMs`, portées dont le minutage a modifié l’ordre, marqueur `unconfirmed` si les effets d’un écrivain restent incertains, et `contextKey`, l’empreinte du contexte à la fin du run (voir plus bas). |

Écritures : les lignes sont mises en file dans l'ordre, écrites par lots (`appendFile`) puis synchronisées (`fsync`) ; une promesse d'ajout ne se résout qu'une fois la ligne sur disque. `start()` et `record()` attendent leur ligne ; les lignes de décision partent sans attendre, mais toute ligne `started` ultérieure attend qu'elles soient sur disque (même file), donc aucun agent ne part avant que les décisions qui le précèdent soient durables. Après un échec d'écriture, le journal refuse tout (pas de trou dans le fichier) et le run échoue avec `JOURNAL_IO`.

La lecture ignore un fragment final sans fin de ligne ou une dernière ligne dont le JSON est incomplet. Un enregistrement JSON complet mais invalide rend le journal inutilisable (`JOURNAL_FORMAT`), même en dernière position. Un journal vide se reprend comme un run neuf.

Chaque acquisition publie atomiquement un fichier numéroté dans `locks/`, avec le PID du propriétaire. Un saut de ligne marque sa libération. Quand le propriétaire a disparu, la reprise réclame le numéro suivant. Plusieurs tentatives concurrentes peuvent le réclamer, mais une seule obtient le verrou. Les anciens journaux avec un fichier `lock` restent lisibles. Un `runId` qui a déjà un journal doit être ouvert avec `resumeFrom`.

### Reprise : même runId, nouvelle génération

Décision prise pour cette étape (réversible, à confirmer) : **la reprise garde le `runId`**, comme Claude Code (`resumeFromRunId`). Le fichier n'est jamais réécrit : la reprise ajoute une **génération** (en-tête `generation` n, puis ses lignes) à la suite des précédentes. Avant d'ajouter quoi que ce soit, elle copie le fichier dans `journal.jsonl.bak`, puis tronque la dernière ligne coupée s'il y en a une. Le fichier garde ainsi tout l'historique (ce qui a été relancé et pourquoi), lisible par l'app.

Pour la génération suivante, les générations se replient en une liste d'appels réutilisables, dans l'ordre chronologique réel : d'abord les appels enregistrés que la génération a servis ou n'a pas tranchés (s'ils sont avant sa barrière), dans leur ordre d'origine, puis les appels qu'elle a lancés, dans leur ordre de démarrage. Les appels invalidés par une barrière, relancés ou déclarés retirés en sortent. Un résultat servi a été calculé dans une génération antérieure, donc avant tout ce que la génération suivante a lancé : c'est la chronologie des effets de bord, celle dont D15 a besoin.

Le résultat en cache compte à son usage d’origine dans `budget.spent()` et `budget.remaining()`, pour que le script retrouve son état logique après un appel. Seuls les jetons dépensés pendant l’exécution courante entrent dans `RunResult.usage` et dans le seuil d’admission des nouvelles tentatives. Le détail d’origine est dans `agent.cached.originalUsage`.

### La règle D15 (`scheduler.ts`)

1. L’identité structurelle utilise la portée, le hash de l’appel et son numéro d’occurrence. Les libellés et les phases servent à l’affichage.
2. Le journal garde séparément l’ordre des démarrages et l’ordre où les résultats sont devenus disponibles. Une ligne `hit` peut préciser le nouvel ordre d’observation d’un résultat calculé dans une ancienne génération.
3. Lorsqu’un écrivain doit tourner, la barrière remonte aux résultats qui ont pu observer ses effets pendant leur exécution. Un lecteur peut avoir démarré avant cet écrivain. Seuls les résultats réussis peuvent être réutilisés.
4. Une modification du script, des arguments ou du plan d’exécution déclenche un repli prudent au premier chevauchement avec un écrivain. Le runtime privilégie la réexécution des appels concernés tant que leur dépendance ne peut pas être démontrée. La reprise d’un plan identique conserve le cache quand les appels enregistrés restent compatibles.
5. Si les résultats en attente dépendent d’un appel que le script ne peut plus atteindre, l’ordonnanceur le déclare retiré après la fin du tick courant. Un écrivain retiré pose aussi une barrière.

Le journal conserve une empreinte de contexte (`contextKey`) liée au dossier de travail canonique et à son commit Git. Les autorisations comptent appel par appel : l’empreinte d’un appel contient son modèle effectif et la liste des modèles autorisés sur son harnais. Autoriser un harnais de plus, ou relancer un agent sur un autre, garde donc le résultat des autres appels. Elle est lue au début du run (en-tête `generation`), puis de nouveau à la fin, une fois les agents arrêtés (ligne `end`) : les agents du run peuvent eux-mêmes déplacer le commit. La reprise compare son empreinte à celle de fin de la génération précédente, ou à celle de début quand la génération n’a pas de ligne `end` (plantage) ou vient d’une version antérieure du runtime. Un commit fait par les agents du run ne compte donc pas comme un changement ; un commit fait ensuite, oui. Un changement écarte l’ancien cache et enregistre le motif `context-changed`. L’empreinte du plan (`planKey`) couvre les arguments, la politique d’autorisation et les paramètres d’exécution. Les valeurs brutes restent hors des empreintes enregistrées. Les fichiers de travail non committés et les paramètres externes du harnais peuvent être versionnés avec `resumeContext`. Les journaux plus anciens restent lisibles et leurs entrées sans contexte vérifiable sont traitées avec prudence.

L’écriture de `end` peut marquer des effets incertains. Après ce marqueur, ou après un crash avec un écrivain lancé sans résultat enregistré, le runtime demande de contrôler l’état des changements avant de reprendre avec `acknowledgeUnconfirmed`. Après un arrêt confirmé, un ancien résultat sans enregistrement garde le motif `unfinished`. Le journal n’applique aucune compensation aux effets du script.

### Vérification de la reprise

La suite `tests/journal/sim-scenarios.test.ts` compare les résultats repris à ceux d’un run neuf pour différents ordres d’exécution, avec un oracle qui utilise les intervalles entre démarrage et résultat. Les tests d’intégration reproduisent aussi un lecteur qui voit l’écriture d’un agent démarré après lui, une deuxième reprise du run modifié, un changement de dossier ou de commit et un arrêt sans confirmation. Les cas à l’identique vérifient la réutilisation intégrale quand aucun appel ne doit être rejoué.

### Limites connues

- Le journal enregistre les empreintes des sous-workflows chargés depuis le disque. Une empreinte manquante ou différente entraîne une reprise prudente. Un ancien journal ne contient que l’empreinte du script parent.
- Un appel émis mais jamais lancé (en attente de place au moment de l'arrêt) n'a pas de ligne : à la reprise il est "nouveau" et, s'il peut écrire, pose sa barrière au plus tôt. En pratique il est émis après que les résultats en cache ont été servis, donc sans effet, mais ce n'est pas garanti.
- Un écrivain isolé dans un worktree pose une barrière comme les autres (piste du README de Q3, non simulée).
- Après un plantage (pas de ligne `end`), l'empreinte de référence est celle du début du run : si un agent avait commité avant le plantage, la reprise écarte tout le cache.
- Les fichiers modifiés par un run ne sont pas remis en état à la reprise (comme chez Claude Code).
- Un script qui consulte le budget pendant des appels concurrents peut voir des mesures intermédiaires différentes, selon l’ordre d’arrivée de l’usage en direct.

## Événements

`run.start`, `phase`, `agent.start`, `agent.cached`, `agent.activity`, `agent.usage`, `agent.end`, `agent.error`, `log`, `permission.gap`, `run.end`. Chaque événement porte `runId`, `executionId` (une exécution du run : une reprise en reçoit un nouveau), un numéro de séquence `seq` strictement croissant au sein de l'exécution et `ts`, horodatage hôte. Un client qui lève ne change pas le run. Les événements émis après `run.end` sont ignorés. `agent.error` indique si l'erreur arrive au script comme exception (`thrown: true`) ou comme `null`, et porte `retryable` et `resetsAt` quand l'exécuteur les donne. `agent.activity` relaie l'activité normalisée d'un agent en cours (pas journalisée) ; `agent.usage` donne l'usage de l'appel jusque-là, toutes tentatives comprises. `agent.end` et `agent.error` portent `harness` (`model` réellement utilisé, `session`), aussi dans `AgentRecord.harness`. `permission.gap` porte `tools` quand le trou concerne certains outils.

`call.node` relie un appel au graphe statique : c'est l'`id` du nœud rendu par `dw graph` (`agent:<offset>`). Le royaume du script lit la position de l'appelant dans la pile de V8 au moment de l'appel, avec ses propres réglages d'`Error` le temps de la capture, puis l'hôte la rapproche des appels directs à `agent()` relevés au chargement. Le champ manque quand le rapprochement est impossible : alias, `agent` passé comme fonction, `eval`, sous-workflow. Il ne participe pas à l'identité D15.

Journal : `run.start.journal` donne le fichier, la génération et, pour une reprise, la génération reprise et le nombre d'appels réutilisables. `agent.cached` porte `source` (l'appel enregistré servi) et `originalUsage` (ce qu'il avait coûté, à ne pas additionner à l'usage du run). `agent.start.rerun` donne, sur un run repris, la raison de la relance (voir plus haut).

## API et CLI

`runWorkflow({ script | scriptPath, args, executors, defaultExecutor, permissionsConfig, concurrency, maxAgents, budget, journal | journalDir, resumeFrom, acknowledgeUnconfirmed, resumeContext, onEvent, signal, timeoutMs, stallMs, cleanupTimeoutMs, cwd, validateResult, workflows, runId })` renvoie `{ runId, executionId, result, usage, logs, agents, issues, racyScopes, journal? }`. `timeoutMs` borne la durée du script (aucune limite par défaut ; à l'échéance, arrêt avec `RUN_TIMEOUT`) ; `stallMs` fixe le silence toléré d'un agent avant de relancer sa tentative (20 minutes par défaut) ; `cleanupTimeoutMs` borne l'attente de l'arrêt des agents (15 s par défaut, puis `STOP_UNCONFIRMED`). `issues` liste les branches de `parallel()` et `pipeline()` qui ont échoué. Rejets : `ScriptLoadError` (script refusé, rien n'a tourné), `WorkflowError` avec `INVALID_RUN_OPTIONS`, `JOURNAL_NOT_FOUND`, `JOURNAL_LOCKED`, `JOURNAL_FORMAT` ou `JOURNAL_IO` (journal inutilisable, rien n'a tourné), `RunFailedError` (le run a démarré puis a échoué ou a été arrêté ; porte les logs, les agents, l'usage et la pile du script ; code `JOURNAL_IO` si le journal a cessé de pouvoir écrire). Le script est chargé avant l'ouverture du journal : un script refusé ne crée ni dossier ni verrou. Chaque `AgentRecord` d'un run repris porte `source` (servi) ou `rerun` (relancé).

Le CLI `dw` est décrit dans le README (commandes, formats `human`, `json` et `ndjson`, options). Points qui touchent au runtime : `--executor` choisit les harnais (`claude-code`, `codex`, `opencode`, `fake`), répétable, le premier est l'exécuteur par défaut ; sans lui, l'exécuteur factice (rien n'est dépensé). `--permissions` donne la configuration D5. Les exécuteurs sont fermés à la fin du run (serveur OpenCode arrêté), y compris après `SIGINT` ou `SIGTERM`. `dw resume` et, en format humain, `dw run` journalisent dans `.dw/runs` par défaut ; `dw run` en JSON ou NDJSON ne journalise qu'avec `--journal-dir`. Code de sortie 0 si le run aboutit, 1 si le script est refusé, si le journal est inutilisable ou si le run échoue, 2 pour une ligne de commande invalide, 130 ou 143 après `SIGINT` ou `SIGTERM`.

## Dépendances

Versions vérifiées avec `npm view` le 2026-12-15, épinglées exactement. Les deux SDK ont été revérifiés le 2026-12-16 : 0.3.348 et 1.19.6 sont toujours les versions `latest`.

| Paquet | Version | Type | Raison |
| --- | --- | --- | --- |
| `acorn` | 8.19.0 | exécution | Analyse du script (autorisé par la consigne). 8.19.1 et 8.19.2 datent du 2026-12-11 ; 8.19.0 (2026-10-05) laisse un délai de plus de deux semaines. |
| `ajv` | 8.20.0 | exécution | Validation des schemas (autorisé par la consigne). Import nommé `{ Ajv }`, compatible NodeNext. |
| `typescript` | 7.0.2 | développement | `tsc` (D16). Dernière version stable. |
| `vitest` | 5.1.2 | développement | Tests (D16). |
| `vite` | 8.4.0 | développement | Dépendance pair obligatoire de vitest 5. Épinglée pour ne pas laisser npm installer 8.4.4, publiée le jour même. |
| `@types/node` | 22.20.7 | développement | Types de Node, alignés sur `engines` (Node 22 ou plus). |
| `@anthropic-ai/claude-agent-sdk` | 0.3.348 | exécution | Adaptateur Claude Code (D18). Version courante demandée par la consigne, publiée le jour même, alignée sur le CLI local 2.1.348. Embarque son binaire Claude Code (paquet optionnel par plateforme). Ses dépendances pairs (`zod`, `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`) sont installées par npm sans figurer dans `package.json`. |
| `@opencode-ai/sdk` | 1.19.6 | exécution | Adaptateur OpenCode (D18), client `v2`. Compatible avec le serveur 1.18.31 installé (voir `harnesses.md`). Le client est chargé via `v2/client`. La dépendance transitive `cross-spawn` est épinglée à 7.1.2. |

Aucune autre dépendance : l'analyse de l'AST, le sémaphore, les worktrees (`git` via `child_process`), le lancement de `opencode serve` et la ligne de commande (`node:util` `parseArgs`) utilisent Node seul. Les deux SDK sont importés à la demande (`import()` au premier agent) : le runtime se charge sans eux.

## Choix faits et pourquoi

- **Capacité `agentType`** ajoutée au contrat des exécuteurs, pour refuser un `agentType` avant le lancement. Un exécuteur qui découvre à l'exécution qu'il ne peut pas honorer la demande renvoie une erreur de code `CAPABILITY`, qui devient une exception (Claude Code lève pour un type inconnu) et non `null`.
- **Erreurs avant le journal** (options, autorisation, capacité, schema, plafond d'agents) : exception dans le script, pas d'événement d'agent, pas d'entrée dans `agents`, pas de place dans le compteur. Le refus pour budget arrive après le journal, quand l'appel obtient sa place : l'appel compte alors dans le compteur et figure dans `agents` avec une erreur.
- **Liste `allow` vide** (`dw.permissions.tools.allow: []`) : aucun outil accordé, jamais tous. Sur un harnais sans listes d'outils, elle produit un `permission.gap`.
- **Corps en mode strict** : le script est analysé comme un module ES, qui est strict.
- **`meta`** : `export const` exigé, une seule déclaration ; les autres exports sont refusés (le corps tourne dans une fonction) ; `meta` peut se trouver n'importe où au niveau racine ; les champs inconnus sont gardés.
- **Contrôles statiques sur tous les scripts**, pas seulement les scripts passés en ligne.
- **Budget** : `null` ou un nombre positif ; 0 est refusé au lieu de reproduire l'asymétrie de Claude Code (plafond inactif mais `remaining()` à 0).
- À la fin du script ou lors d’un arrêt, le runtime annule les agents en cours et attend leur nettoyage avant de clore le journal et d’émettre `run.end`. Tant qu’ils n’ont pas terminé, le journal reste verrouillé. Le CLI traite `SIGINT` et `SIGTERM` comme des demandes d’arrêt.
- **Promesses des hooks** marquées comme gérées : un `agent()` jamais attendu qui échoue ne fait pas planter le processus hôte.
- Les worktrees sont créés en HEAD détachée dans le dossier temporaire du système. Le runtime garde un worktree qui contient des modifications, des fichiers non suivis ou ignorés, ou un nouveau commit. Le `cwd` de l’agent reprend le sous-dossier du `cwd` du run.
- **Workflows nommés** : option `workflows` de `runWorkflow` ; un `{ scriptPath }` relatif est résolu depuis le dossier du script parent.
- Les SDK sont chargés à la demande. L’adaptateur OpenCode lance son serveur avec un mot de passe aléatoire et l’arrête via `close()`. Il crée une session par agent. Les demandes d’approbation en cours de run sont refusées. Les versions de protocole sont `3` pour Claude Code, `2` pour Codex et `4` pour OpenCode. Une modification des garanties de permissions change la version et invalide les entrées du harnais concerné. [Détail des adaptateurs](harnesses.md)
- **Usage en direct** compté dans `budget.spent()` dès qu'il arrive, puis remplacé par l'usage final ; le plafond reste vérifié au lancement de chaque agent (pas d'arrêt d'un agent en cours, Q12).
- **Journal** (étape 2) : la reprise garde le `runId` et ajoute une génération au même fichier, avec une copie `.bak` ; seuls les résultats réussis sont réutilisés ; un résultat servi ne coûte rien au budget ; l'ordre enregistré est celui du démarrage réel ; un échec d'écriture du journal fait échouer le run plutôt que de lancer un agent non enregistré ; le CLI n'écrit de journal que si `--journal-dir` est donné. Détail et raisons : "Journal et reprise".

## Écarts connus avec Claude Code

- Le budget vient des options du run et ne compte que ce run ; chez Claude Code il vient d'une directive "+500k" et le pool est partagé avec la conversation du tour.
- `workflow(name)` ne connaît que l'option `workflows` : ni `.claude/workflows/`, ni `~/.claude/workflows/`, ni les workflows intégrés (`deep-research`, `code-review`).
- Sans sortie structurée native, une nouvelle tentative est un nouvel agent avec le message d'erreur, pas une relance dans la même conversation : plus coûteux, contexte perdu. Avec sortie native, le runtime revalide l'objet.
- Le schema est vérifié avant le lancement (racine `type: 'object'`, `required` inclus dans `properties`, méta-schema). Ajv par défaut (draft-07), formats non validés.
- `stallMs` : une tentative qui ne transmet plus rien (activité ou usage) pendant ce délai repart du même prompt, cinq fois au plus ; le temps passé dans les outils de l'agent ou en attente d'une limite d'usage ne compte pas. Les fichiers déjà modifiés restent modifiés. Après six tentatives silencieuses, `agent()` lève `AGENT_STALLED` (« agent stalled on all 6 attempts ») : `null` dans `parallel()` et `pipeline()`, échec du run sinon. Défaut : 20 minutes, `stallMs` du run ou de l'appel. Pas de saut d'agent par l'utilisateur. `recordFailure`, cité par `internals.md`, n'existe pas.
- `isolation` n'accepte que `'worktree'` : `'remote'` lève comme chez Claude Code, toute autre valeur lève aussi. Pas de note ajoutée au prompt d'un agent en worktree.
- Les lignes de log d'un budget dépassé utilisent une virgule (`parallel: 2 slots dropped, token budget exceeded`) ; `pipeline()` écrit la même ligne de synthèse.
- Le budget n'est vérifié qu'au lancement de chaque agent. `parallel()` et `pipeline()` ne le vérifient pas à l'entrée, alors que Claude Code (`internals.md`, 2.1.187) rejette alors tout l'appel : après dépassement, ils rendent ici des `null` avec la ligne de synthèse. Un `agent()` refusé pour le budget lève comme chez Claude Code, mais compte dans le compteur d'agents. Raison : un résultat en cache reste servi après le seuil.
- Durée d'un run illimitée par défaut, comme dans Claude Code dont la documentation ne décrit aucune limite (vérifié le 2026-12-18). `timeoutMs` et `--timeout-ms` en fixent une, puis arrêt avec `RUN_TIMEOUT`.
- Les mots-clés inconnus d'un schema sont refusés (`strictSchema` d'Ajv, son réglage par défaut) pour attraper les fautes de frappe (`mininum`) : un schema qui porte une extension comme `nullable` lève ici. Le réglage d'Ajv de Claude Code n'est pas vérifié.
- Le contrôle statique refuse aussi `Date()` avec argument et tout accès à `Date.now` ou `Math.random`, même non appelé ou masqué par une variable locale.
- `Intl.DateTimeFormat#format()` sans date, `Temporal.Now`, `Atomics.wait()` et `Atomics.waitAsync()` lèvent (comportement de Claude Code non vérifié).
- Libellé par défaut : espaces repliés puis 60 premiers caractères.
- Concurrence par défaut `clamp(cpus - 2, 2, 16)`, celle de `internals.md` (2.1.187) ; la description récente du tool annonce 8. La variable `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` n'est pas lue.
- La reprise applique l’identité structurelle et l’invalidation D15. Les scénarios de conformité testent la reprise à l’identique depuis le premier run. Une reprise après plusieurs générations peut encore relancer des appels dans le cas décrit dans [les limites du journal](#limites-connues).
- Le journal vit dans un dossier choisi (`journalDir`), pas sous la session : une reprise est possible depuis un autre processus ou une autre session. Format propre (`dw-journal/1`), différent du `journal.jsonl` de Claude Code (lignes `started` et `result` seulement, clé `v2:`).
- Un appel enregistré en erreur est relancé sans invalider ce qui suit s'il est en lecture seule ; chez Claude Code, le premier échec relance tout ce qui suit.
- Un effort entier n'est transmis à aucun harnais (le Claude Agent SDK n'accepte que les cinq niveaux) ; un avis le signale.
- Sur OpenCode, `agentType` désigne un agent OpenCode et `model` s'écrit `fournisseur/modèle` ; les alias de Claude Code (`haiku`, `sonnet`...) y sont refusés avant le lancement.
- Une promesse rejetée créée par le script lui-même (pas par un hook) et jamais attendue remonte au processus hôte ; le CLI l'affiche sans planter.
