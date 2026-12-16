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

Chaque tour reçoit un objet JSON avec `messages` (objets `role: "user" | "assistant"` et `content`, le dernier message venant de l’utilisateur), `size` (`unrestricted`, `small`, `medium` ou `large`) et `clarify` (booléen). Ajoute `script` pour fournir le brouillon courant et `constraints` pour transmettre une liste d’exigences. Les directives de taille conseillent le builder. Le client renvoie l’historique au tour suivant pour permettre la discussion et les révisions.

La réponse `version: 1` contient `message` et `usage` pour le tour. Le champ `script` contient une proposition complète passée au contrôle statique de `dw`. `issues` donne les diagnostics d’une proposition rejetée, et `warnings` liste les écarts de permissions du harnais. En cas d’échec du tour, la réponse contient `error`. Lance un script accepté avec `dw run`.

Pour un tour réel, sélectionne le harnais avec `--executor` et son modèle avec `--model`. `--permissions` applique l’autorisation de modèles du lancement. Tu peux transmettre une requête sauvegardée dans un fichier avec `--request @conversation.json`.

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

### Retrouver et reprendre un run

```sh
dw runs --limit 10
dw inspect wf_xxxxxxxxxxxx
dw inspect wf_xxxxxxxxxxxx --results
dw resume wf_xxxxxxxxxxxx workflow.js
```

En format humain, `dw run` enregistre le run dans `.dw/runs/<runId>/journal.jsonl`. Passe `--journal-dir <dossier>` pour choisir un autre emplacement. `dw runs`, `dw inspect` et `dw resume` utilisent aussi `.dw/runs` par défaut. `dw inspect` relit les générations et les appels du journal. `--results` ajoute les résultats des appels réussis.

`dw resume` relance le script sous le même identifiant et applique les règles d’invalidation D15. Pour reprendre à l’identique, réutilise le dossier de travail, les arguments, le harnais et le modèle du lancement. Si tu as utilisé un journal personnalisé, repasse son chemin aux commandes de suivi. [Journal et reprise](docs/architecture.md#journal-et-reprise)

La reprise compare le dossier canonique et sa révision Git avec l’état laissé par le run précédent : un commit fait par ses agents garde le cache, un commit fait ensuite l’écarte. Utilise `--resume-context <id>` pour versionner un profil de harnais ou un ensemble d’entrées qui change sans nouveau commit Git. Après un arrêt non confirmé, inspecte les effets du run avant d’utiliser `--acknowledge-unconfirmed`.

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

`--budget <jetons>` fixe le seuil de jetons de sortie au-delà duquel le runtime cesse de lancer de nouvelles tentatives. Les agents déjà en cours peuvent faire dépasser ce seuil. `--cwd` désigne le répertoire de travail des agents. `--timeout-ms` borne la durée du run, 30 minutes par défaut.

En NDJSON, chaque ligne porte `version: 1`. La paire `(executionId, seq)` permet d’ordonner les événements au sein d’une exécution. Une reprise conserve le `runId` et reçoit un nouvel `executionId`. La ligne finale `run.result` contient le résultat ou l’erreur, le statut du run et le code de sortie du CLI. Les diagnostics restent sur stderr.

Le client doit lire stdout pendant le run. Si la file d’événements non livrés dépasse 1 Mio, le CLI demande l’arrêt du run et signale `EVENT_OUTPUT_FAILED` sur le flux où il peut encore écrire.

`dw graph workflow.js --json` valide le script et renvoie un graphe statique sans lancer le workflow. La réponse `version: 1` contient `meta`, les `nodes` et leurs `children`. Les nœuds repèrent les appels directs et les structures de contrôle visibles dans le code. Les appels indirects, les conditions et le nombre d’itérations se précisent pendant le run. Les plages `agent.prompt` et `agent.options` utilisent des offsets UTF-16 dans le script. `agent.options.insert` indique qu’un deuxième argument peut être ajouté à cet emplacement.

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
- `docs/harnesses.md` : les trois harnais de la V1 et ce qu'il faut vérifier sur chacun
- `docs/prior-art/` : analyses des projets existants
- `docs/idees-a-reprendre.md` : bonnes idées repérées ailleurs, à reprendre le moment venu

Le dossier `research/` contient des expériences reproductibles qui ont servi à trancher des questions ; ce n'est pas du code du runtime.

L'interface graphique est un autre repo : `workflow-app`.
