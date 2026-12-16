# workflow-runtime

Runtime local pour exécuter des scripts de dynamic workflows sur Claude Code, Codex et OpenCode. Le noyau inclut le CLI `dw`, un journal persistant pour reprendre un run et un exécuteur factice pour tester un script.

## Utilisation

Le runtime requiert Node 22 ou plus. Pour les outils de développement et les tests, utilise Node 22 à partir de la version 22.12, Node 24 ou Node 26 et suivants.

```sh
npm install
npm run typecheck
npm test
npm run build
node dist/cli.js run mon-workflow.js --args '{"files":["a.ts"]}'
node dist/cli.js run mon-workflow.js --journal-dir .dw/runs
node dist/cli.js run mon-workflow.js --journal-dir .dw/runs --resume wf_xxxxxxxxxxxx
```

Par défaut, `dw run` utilise l’exécuteur factice et affiche le résultat en JSON. Pour lancer de vrais agents, choisis le harnais avec `--executor`. Le premier harnais de la liste sert de défaut. `--permissions` accepte un objet JSON ou `@fichier` avec les harnais et modèles autorisés.

```sh
node dist/cli.js run mon-workflow.js --executor claude-code
node dist/cli.js run mon-workflow.js --executor codex --events
node dist/cli.js run mon-workflow.js --executor opencode \
  --permissions '{"executors":{"opencode":{"enabled":true,"models":["opencode/big-pickle"],"defaultModel":"opencode/big-pickle"}}}'
```

Pour Codex, installe `codex` sur le `PATH` et configure ton compte ou ton fournisseur dans Codex. L’API TypeScript expose `CodexExecutor` avec les options `executable` et `env`. [Fonctionnement de l’adaptateur Codex](docs/harnesses.md#codex)

Avec `--journal-dir`, le run est enregistré dans `<dossier>/<runId>/journal.jsonl`. `--resume <runId>` relance le script sous le même identifiant et applique les règles d’invalidation D15. Pour une reprise à l’identique, réutilise les mêmes options de harnais et de modèle. [Journal et reprise](docs/architecture.md#journal-et-reprise)

La reprise compare le dossier canonique et sa révision Git. Utilise `--resume-context <id>` pour versionner un profil de harnais ou un ensemble d’entrées qui change sans nouveau commit Git. Après un arrêt non confirmé, inspecte les effets du run avant d’utiliser `--acknowledge-unconfirmed`.

### Suivre un run et l’intégrer dans une application

```sh
node dist/cli.js run mon-workflow.js --executor opencode --permissions @permissions.json \
  --cwd /chemin/vers/projet --journal-dir .dw/runs --events \
  --budget 5000 --concurrency 2 --timeout-ms 900000 --fail-on-agent-error
```

`dw inspect <runId> --journal-dir .dw/runs` relit les générations et les appels disponibles dans le journal. Ajoute `--results` pour récupérer les résultats des appels réussis. Le réglage `--events` reste destiné au suivi en direct.

Le budget s’applique aux tokens de sortie. Une fois le plafond atteint, le runtime cesse de lancer de nouveaux agents. Les agents déjà partis peuvent dépasser ce total. `--cwd` désigne le répertoire de travail des agents.

Avec `--events`, stdout contient un objet JSON par ligne, chacun marqué `version: 1`. Les événements portent la paire `(executionId, seq)`, qui permet de les ordonner au sein d’une exécution. Une reprise conserve le `runId` et reçoit un nouvel `executionId`. La ligne finale `run.result` contient le résultat ou l’erreur, le statut du run et le code de sortie du CLI. Les diagnostics restent sur stderr.

Le client doit lire stdout pendant le run. Si la file d’événements non livrés dépasse 1 Mio, le CLI demande l’arrêt du run et signale `EVENT_OUTPUT_FAILED` sur le flux où il peut encore écrire.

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
