# workflow-runtime

Runtime local pour exécuter des scripts de dynamic workflows sur Claude Code, Codex et OpenCode. Le noyau inclut le CLI `dw`, un journal persistant pour reprendre un run et un exécuteur factice pour tester un script.

## Démarrer

Le runtime requiert Node 22 ou plus. Pour les outils de développement et les tests, utilise Node 22 à partir de la version 22.12, Node 24 ou Node 26 et suivants.

```sh
npm ci
npm run typecheck
npm test
npm run build
node dist/cli.js
node dist/cli.js studio /chemin/vers/un/projet
```

Lance `dw` sans argument pour ouvrir le **Studio plein écran** dans un terminal interactif. `dw studio [dossier]` choisit le projet à afficher. Pour utiliser la commande `dw` des exemples ci-dessous, exécute `npm link` depuis le dépôt après la compilation. Depuis le dépôt, `node dist/cli.js` est également disponible.

### Piloter un workflow dans le Studio

- **Workflows** permet de cliquer sur un script détecté, d’en ouvrir un par son chemin ou d’en créer un. **Démo** lance un workflow factice dans un dossier temporaire. La commande `dw demo` propose aussi ce parcours en mode ligne.
- **Préparer le run** ouvre un formulaire avec le harnais, le modèle, le dossier de travail, les arguments JSON, le budget de sortie et la concurrence. Le formulaire sélectionne la simulation par défaut. Le bouton **Lancer le run réel** apparaît après le choix d’un harnais réel.
- **Run** affiche les agents, l’activité, l’usage et le résultat. Clique sur **Arrêter** ou presse Ctrl+C pour demander l’arrêt, puis sur **Journal** pour ouvrir son historique.
- **Historique** affiche les runs journalisés et permet de cliquer sur **Reprendre**. Les paramètres d’un lancement sont réutilisés tant que le Studio reste ouvert. Après réouverture, renseigne le script et les paramètres d’origine dans le formulaire.

Le Studio utilise le suivi souris SGR de xterm. Tab et Entrée permettent de naviguer et d’activer les contrôles, les flèches parcourent les listes et la molette fait défiler les volets. Utilise `dw studio --no-mouse` pour une session au clavier uniquement. Les commandes ligne restent disponibles dans un terminal sans plein écran. [Séquences de contrôle xterm](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html)

### Créer et tester un workflow

```sh
dw init
dw check workflow.js
dw run workflow.js --args '{"focus":"Préparer l’arrivée d’un contributeur"}'
```

`dw init [script]` crée un fichier de départ, `workflow.js` par défaut. Si le fichier existe, la commande le laisse intact. `dw check` vérifie le script sans l’exécuter. Tant que tu ne choisis pas de harnais, `dw run` utilise l’exécuteur factice.

### Simuler un workflow

```sh
dw run workflow.js --simulate --events --journal-dir .dw/runs
dw resume wf_xxxxxxxxxxxx workflow.js --simulate
```

`--simulate` exécute le cheminement du script avec des réponses factices, y compris pour les étapes qui déclarent leur propre harnais ou modèle. Les sorties structurées sont des exemples générés à partir du schéma. Les profils, skills et serveurs MCP sont ignorés, aucun worktree n’est créé et les appels ne peuvent pas écrire. Passe les entrées ordinaires avec `--args` ou `--cwd` et laisse le simulateur utiliser les déclarations du script pour les harnais.

Le résultat, les événements de run et le journal portent `simulated: true`. Les appels indiquent `executor: "fake"` et conservent le harnais déclaré dans `requestedExecutor` lorsqu’il diffère. Reprends une simulation avec `--simulate`. Pour exécuter réellement le workflow après une simulation, démarre un nouveau run.

### Discuter avec le builder

```sh
dw builder --request '{"messages":[{"role":"user","content":"Prépare une checklist de démarrage."}],"size":"small","clarify":true}' \
  --executor fake --format json
```

Chaque tour reçoit `messages`, `size` et `clarify`. Chaque message indique un `role` (`user` ou `assistant`) et un `content`. Termine par un message utilisateur. La taille conseillée peut être `unrestricted`, `small`, `medium` ou `large`. Tu peux fournir le brouillon dans `script` et une liste de contraintes dans `constraints`.

Avec `clarify: true`, le premier tour demande des précisions. La réponse peut contenir `questions`, une liste de une à trois entrées `{ prompt, choices }`. Chaque question propose deux à quatre réponses. Affiche-les comme boutons et laisse une saisie libre. Au tour suivant, renvoie la conversation, l’introduction de l’assistant, les questions et les réponses dans le texte des messages. Le simulateur conserve la demande initiale avec les précisions.

`allowedHarnesses` impose les harnais du workflow hors de la conversation, par exemple depuis des boutons : `["opencode"]`. Le Builder en reçoit la règle. À la sortie, chaque agent doit écrire `dw.executor` avec l’un d’eux. Sinon, le Builder fait corriger le script. Un script qui garde un harnais exclu n’est jamais transmis, et `issues` porte le code `HARNESS_NOT_ALLOWED`.

Le champ `harnesses` décrit les harnais disponibles pour exécuter le workflow, par exemple `[{"id":"codex","models":["gpt-…"],"defaultModel":"gpt-…"},{"id":"claude-code"}]`. Quand l’utilisateur nomme un harnais pour tout le workflow ou pour un rôle, le Builder l’écrit dans `dw.executor` pour les agents concernés. Son choix prévaut sur le harnais du Builder. Le champ `model` n’apparaît dans le script que si l’utilisateur nomme un modèle. Le simulateur reconnaît aussi les harnais nommés et propose un agent pour chacun.

Avec `readOnly: true`, le Builder demande `dw.permissions.mode: "read-only"` pour les agents du script. Le simulateur l’ajoute à son exemple. Pour un tour avec un vrai modèle, le Builder demande également de renseigner `dw.executor` avec son propre harnais lorsque le script ne fait aucun choix explicite. Vérifie la proposition et applique aussi la politique du workflow au lancement. Les limites effectives restent propres à chaque harnais.

La réponse `version: 1` contient `message` et `usage`. Un tour de clarification ne renvoie aucun script. Lorsqu’une proposition passe le contrôle statique, `script` contient le JavaScript complet. Si le script est refusé ou demande un modèle absent de `harnesses`, le Builder le fait corriger par le modèle, deux fois au maximum, et `usage` cumule ces tentatives. `issues` contient les diagnostics qui subsistent. Un script que le runtime sait charger accompagne alors ses diagnostics, un script refusé est omis. `warnings` donne les écarts de permissions du harnais d’écriture, `model` le modèle qui a répondu lorsque le harnais l’indique. Le champ `error` décrit un échec du tour. L’exécution du workflow créé passe par `dw run`.

Avec `--format ndjson`, le tour émet une ligne `builder.start`, des lignes `builder.activity` (`attempt`, `activity`) et `builder.repair` (`attempt`, `issues`) avant chaque correction, puis une seule ligne finale `builder.result` avec les champs de la réponse ou `error`. Chaque ligne porte `version: 1`.

Avec `--cwd <dossier>`, le Builder travaille sur ce projet, comme un agent ouvert dans le dossier. Chaque tour reçoit un aperçu préparé par `dw` : arborescence sans les fichiers ignorés par Git ni les dépendances, fichiers d’instructions (`AGENTS.md`, `CLAUDE.md`, README), commandes du manifeste et état Git. Le Builder conçoit le workflow sans faire son travail : il ne lit pas le code, et `glob` lui sert seulement à explorer la structure. Lire et diagnostiquer reviennent aux agents du workflow. Claude Code et OpenCode appliquent cette restriction. Codex ne sait pas restreindre ses outils un par un : chez lui, elle passe par la consigne et l’écart est signalé. Le contenu des fichiers de secrets (`.env`, clés) n’est jamais lu pour l’aperçu. Les explorations apparaissent dans les lignes `builder.activity`. Sans `--cwd`, le Builder n’a aucun outil.

Pour un tour réel, sélectionne le harnais avec `--executor` et, si tu veux, son modèle avec `--model`. Sans modèle, le harnais utilise son réglage par défaut. `--permissions` applique l’autorisation de modèles du lancement. Tu peux transmettre une requête sauvegardée dans un fichier avec `--request @conversation.json`.

### Découvrir les modèles d’un harnais

```sh
dw models --executor claude-code --format json
dw models --executor codex --format json
dw models --executor opencode --format json
```

`dw models` renvoie le catalogue sans lancer d’inférence. La réponse JSON contient `version: 1`, `executor` et `models`. Utilise l’`id` exact d’une entrée comme modèle, notamment `fournisseur/modèle` pour OpenCode. Une entrée peut aussi contenir `name`, `provider`, `description` ou `isDefault`. En cas d’échec, la réponse contient `error`. `--timeout-ms` fixe le délai de découverte.

La commande utilise le SDK Claude Code, le catalogue Codex App Server ou le CLI OpenCode. Avec un endpoint explicite, elle utilise une route de liste Anthropic ou OpenAI-compatible sur ce fournisseur. Certains endpoints d’inférence ne fournissent pas de catalogue. La découverte réutilise le profil `DW_HARNESS_CONFIG` et les autorisations du workflow restent définies par `--permissions`. [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#list-models-modellist) · [CLI OpenCode](https://opencode.ai/v1/docs/cli#models)

### Exécuter avec un harnais

Sélectionne un harnais avec `--executor`. Si tu en passes plusieurs, le premier est le harnais par défaut. Le raccourci `--model` fonctionne avec un seul `--executor` explicite, parmi `claude-code`, `codex` et `opencode`. Utilise `--permissions` à la place de `--model` pour configurer plusieurs harnais ou plusieurs modèles autorisés. Cette option accepte du JSON ou `@fichier`.

```sh
dw run workflow.js --executor claude-code
dw run workflow.js --executor codex
dw run workflow.js --executor opencode --model opencode/big-pickle
dw run workflow.js --executor opencode \
  --permissions '{"executors":{"opencode":{"enabled":true,"models":["opencode/big-pickle"],"defaultModel":"opencode/big-pickle"}}}'
```

Pour Codex, installe `codex` sur le `PATH` et configure ton compte ou ton fournisseur dans Codex. L’API TypeScript expose `CodexExecutor` avec les options `executable` et `env`. [Fonctionnement de l’adaptateur Codex](docs/harnesses.md#codex)

Dans un script, chaque agent peut choisir son harnais avec `dw.executor`. `dw.harness` est accepté comme alias.

```js
const audit = await agent("Audite le README.", { label: "Auditer", dw: { executor: "codex", permissions: { mode: "read-only" } } });
return await agent("Relis cet audit : " + audit, { label: "Relire", dw: { executor: "claude-code" } });
```

`dw check`, `dw graph` et `dw run` refusent une option `dw` littérale invalide avant de lancer un agent, avec la ligne et une suggestion. Dans une politique `--permissions`, `"models": "*"` sans `defaultModel` laisse chaque harnais choisir son modèle par défaut.

### Retrouver et reprendre un run

```sh
dw runs --limit 10
dw inspect wf_xxxxxxxxxxxx
dw inspect wf_xxxxxxxxxxxx --results
dw resume wf_xxxxxxxxxxxx workflow.js
```

En format humain, `dw run` enregistre le run dans `.dw/runs/<runId>/journal.jsonl`. Passe `--journal-dir <dossier>` pour choisir un autre emplacement. `dw runs`, `dw inspect` et `dw resume` utilisent aussi `.dw/runs` par défaut. `dw inspect` relit les générations et les appels du journal. `--results` ajoute les résultats des appels réussis.

En JSON, un run échoué porte `failure` (`code`, `message`, `line`) dans `dw runs` et dans la génération concernée de `dw inspect`. `dw runs` ajoute `executors`, les harnais demandés ou utilisés, ainsi que `durationMs` et `usage` pour la dernière génération. Le champ `error` de `dw runs` reste réservé aux journaux illisibles. Les journaux écrits avant le 17 décembre 2026 ne contiennent ni `failure` ni `durationMs`.

En JSON, `replayEntries[].permissionGaps` conserve les limites de permissions signalées lors d’un appel. Chaque entrée contient `kind`, `message` et parfois `tools`. La reprise d’un résultat en cache les restitue sur l’événement `agent.cached` dans `originalPermissionGaps`. Elles décrivent l’appel initial. La reprise n’engage aucun outil ni coût supplémentaire pour cet appel. Certains anciens journaux ne contiennent pas ces champs.

`dw resume` relance le script sous le même identifiant et applique les règles d’invalidation D15. Pour reprendre à l’identique, réutilise le dossier de travail, les arguments, le harnais et le modèle du lancement. Si tu as utilisé un journal personnalisé, repasse son chemin aux commandes de suivi. [Journal et reprise](docs/architecture.md#journal-et-reprise)

La reprise compare le dossier canonique et sa révision Git avec l’état laissé par le run précédent : un commit fait par ses agents garde le cache, un commit fait ensuite l’écarte. Utilise `--resume-context <id>` pour versionner un profil de harnais ou un ensemble d’entrées qui change sans nouveau commit Git. Après un arrêt non confirmé, inspecte les effets du run avant d’utiliser `--acknowledge-unconfirmed`.

Aucun des trois harnais ne garantit la lecture seule, car un hook ou une extension peut encore écrire. Par prudence, la reprise relance donc aussi les agents qui ont tourné en même temps qu’un agent à refaire. `--trust-read-only` fait confiance au mode `read-only` demandé par le script et garde leurs réponses. Seuls les agents en échec ou modifiés, et ceux qui utilisent leur réponse, repartent.

Pour consulter ou reprendre un run via l’ancienne syntaxe, tu peux aussi utiliser `dw run workflow.js --journal-dir .dw/runs --resume wf_xxxxxxxxxxxx`. En JSON ou NDJSON, indique explicitement le journal avec cette syntaxe. Pour exécuter un script en mode humain sans journal, passe `--no-journal`.

### Suivre un run et l’intégrer dans une application

Le CLI choisit une vue humaine si stdout est un terminal et le JSON si stdout est redirigé. `run`, `resume` et `demo` acceptent `--format human|json|ndjson`. Les commandes `init`, `check`, `runs` et `inspect` acceptent `human` ou `json`. `--no-color`, la présence de `NO_COLOR` ou `TERM=dumb` désactivent les couleurs.

| Format | Sortie de `dw run` |
| --- | --- |
| `human` | Progression sur stderr, puis bilan et résultat sur stdout |
| `json` ou `--json` | Un objet JSON final |
| `ndjson` ou `--events` | Un objet JSON par ligne, puis un enregistrement `run.result` |

```sh
dw run workflow.js --format json
dw run workflow.js --executor opencode --permissions @permissions.json \
  --cwd /chemin/vers/projet --journal-dir .dw/runs --format ndjson \
  --budget 5000 --concurrency 2 --timeout-ms 900000 --fail-on-agent-error
```

Pour enregistrer un nouveau run en format machine, utilise `dw run` avec `--journal-dir <dossier>`.

`--budget <jetons>` fixe le seuil de jetons de sortie au-delà duquel le runtime cesse de lancer de nouvelles tentatives. Les agents déjà en cours peuvent faire dépasser ce seuil. `--cwd` désigne le répertoire de travail des agents. `--timeout-ms` borne la durée du run ; il n’y a aucune limite par défaut, comme dans Claude Code. Un agent qui ne produit plus rien pendant 20 minutes, hors de ses propres outils et des attentes d’une limite d’usage, repart du même prompt, cinq fois au plus. `--stall-ms` change ce délai pour le run, `agent({ stallMs })` pour un appel.

En NDJSON, chaque ligne porte `version: 1`. La paire `(executionId, seq)` permet d’ordonner les événements au sein d’une exécution. Une reprise conserve le `runId` et reçoit un nouvel `executionId`. Les événements d’un appel portent `call.node`, l’identifiant du nœud correspondant dans `dw graph`, lorsque l’appel vient directement du script principal. La ligne finale `run.result` contient le résultat ou l’erreur, le statut du run et le code de sortie du CLI. Les diagnostics restent sur stderr.

Le client doit lire stdout pendant le run. Si la file d’événements non livrés dépasse 1 Mio, le CLI demande l’arrêt du run et signale `EVENT_OUTPUT_FAILED` sur le flux où il peut encore écrire.

Si une erreur du script comporte une position identifiable, `error.issues[]` contient `line` (première ligne à 1) et `column` (première colonne à 0) dans le JSON ou dans `run.result`. Un client doit pouvoir afficher le message seul quand la position est inconnue.

**Choisir la langue de l’interface**

L’aide, les erreurs, les vues humaines, le Studio terminal, l’historique, le graphe, la démo et le Builder simulé sont disponibles en français et en anglais. Le français est le défaut.

```sh
dw --lang en --help
DW_LANG=en dw runs
dw run workflow.js --lang fr --simulate
```

`--lang fr|en` est commun à toutes les commandes. La priorité est **flag > `DW_LANG` > fr**. Une autre valeur produit `INVALID_LANGUAGE` et un code de sortie 2. L’API accepte `locale: 'fr' | 'en'` dans `RunWorkflowOptions` et les options équivalentes exposées.

Les diagnostics conservent `message` et ajoutent optionnellement `localizedMessage`, `messageKey`, `params`, `origin` et `locale`. Les anciens journaux restent lisibles ; `runs` et `inspect` retranscrivent les nouveaux descripteurs dans la langue demandée. La langue ne change ni les hashes ni la réutilisation des appels. `DW_LANG` n’est pas transmis aux harnais. Le contrat complet et l’intégration de l’app sont documentés dans [docs/i18n.md](docs/i18n.md).

**Lire le graphe avant un lancement**

`dw graph workflow.js --json` analyse le script sans l’exécuter. La réponse `version: 1` décrit `meta`, les `nodes` et leurs `children`. Les appels indirects, les conditions et le nombre d’itérations se précisent pendant le run.

- Le champ facultatif `detail` aide à expliquer une condition ou une boucle. Pour `parallel(items.map(item => () => agent(...)))`, une branche représente le modèle répété à l’exécution.
- `agent.executor` donne l’identifiant canonique du harnais. `agent.model`, `agent.effort`, `agent.isolation` et `agent.access` (`read-only` ou `write`) reprennent les réglages littéraux. `agent.objects.dw.fields.executor` désigne la valeur à modifier, même si le script utilise `dw.harness`.
- `agent.prompt` et `agent.options` donnent des plages UTF-16 dans le script, avec une borne `start` incluse et une borne `end` exclue. `agent.options.insert` signale l’emplacement d’un second argument à créer.
- Le `title` d’un agent est son `label`. Quand il est calculé, les variables apparaissent entre accolades, par exemple `Auditer {fichier}`.
- `agent.promptPreview` présente les morceaux d’une consigne calculée dans leur ordre de lecture. Un morceau `{ text }` est du texte. Une plage `{ start, end }` représente une expression à afficher depuis la source. Cela couvre des chaînes interpolées, des concaténations et certains tableaux littéraux assemblés par `join`. Garde la consigne calculée en lecture seule dans un formulaire et propose de modifier directement le code.
- `inputs` contient des paires `{ name, defaultValue }` quand chaque accès aux arguments fournit une valeur simple et cohérente, par exemple `args?.sujet ?? "Revue"`. Propose alors des champs facultatifs. Laisse les valeurs implicites au script. Pour les accès dynamiques, les tableaux ou des valeurs par défaut contradictoires, utilise le JSON complet.

**Interpréter le résultat**

`--fail-on-agent-error` donne un code de sortie 1 si un agent ou une branche a échoué et conserve le résultat partiel. Le statut du runtime peut être `completed` si le script a rendu un résultat malgré cet échec. Le tableau `issues` donne les erreurs des branches sous une forme structurée.

Le CLI encode les résultats en JSON et les dates valides au format ISO. Un résultat qui contient un cycle, une `Map`, un `Set` ou un `BigInt` échoue avec le code `OUTPUT_NOT_SERIALIZABLE`, avant la clôture du journal.

Le dossier `.dw/` est ignoré par Git dans ce dépôt. Un journal contient les instructions et résultats des agents. Choisis un dossier de stockage privé si ton workflow traite des données sensibles.

Pour produire le paquet local, lance `npm ci` puis `npm pack`. L’étape `prepack` génère l’exécutable `dw` et les fichiers d’API dans `dist/`.

## Documents

- `docs/vision.md` : le projet dans son ensemble et le périmètre du runtime
- `docs/decisions.md` : ce qui est décidé
- `docs/open-questions.md` : ce qui reste ouvert, avec les propositions déjà discutées
- `docs/claude-code-compat.md` : le format Claude Code de référence (API, limites, reprise, budget)
- `docs/architecture.md` : modules du runtime, chemin d'un appel d'agent, choix et écarts connus avec Claude Code
- `docs/i18n.md` : langues, descripteurs localisés, compatibilité et intégration des clients
- `docs/harnesses.md` : les trois harnais de la V1 et ce qu'il faut vérifier sur chacun
- `docs/prior-art/` : analyses des projets existants
- `docs/idees-a-reprendre.md` : bonnes idées repérées ailleurs, à reprendre le moment venu

Le dossier `research/` contient des expériences reproductibles qui ont servi à trancher des questions ; ce n'est pas du code du runtime.

L'interface graphique est un autre repo : `workflow-app`.
