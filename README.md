# workflow-runtime

Runtime local pour exécuter des scripts de dynamic workflows sur Claude Code et OpenCode. Le noyau inclut le CLI `dw`, un journal persistant pour reprendre un run et un exécuteur factice pour tester un script. L’adaptateur Codex est prévu pour une étape ultérieure.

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
node dist/cli.js run mon-workflow.js --executor opencode \
  --permissions '{"executors":{"opencode":{"enabled":true,"models":["opencode/big-pickle"],"defaultModel":"opencode/big-pickle"}}}'
```

Avec `--journal-dir`, le run est enregistré dans `<dossier>/<runId>/journal.jsonl`. `--resume <runId>` relance le script sous le même identifiant et applique les règles d’invalidation D15. Pour une reprise à l’identique, réutilise les mêmes options de harnais et de modèle. [Journal et reprise](docs/architecture.md#journal-et-reprise)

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
