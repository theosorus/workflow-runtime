# Format Claude Code de référence

Ce que le runtime doit reproduire pour qu'un script de workflow Claude Code tourne sans modification (D2).

Sources, relues le 2026-12-15 :

- Doc officielle https://code.claude.com/docs/en/workflows, copie du 2026-07-18 : `../workflow-skill/dynamic-workflows/vendor/anthropic-dynamic-workflows.md`
- Description du Workflow tool injectée dans Claude Code : `../workflow-skill/workflow-author/references/workflow-tool-spec.md`, et la version présente dans une session Claude Code du 2026-12-15
- Internals issus du reverse engineering de Claude Code 2.1.187 : `../workflow-skill/workflow-author/references/internals.md` (les noms de symboles changent à chaque version ; seule la sémantique compte)

Le format évolue d'une version à l'autre. Avant d'implémenter un point, le revérifier sur la doc en ligne.

## Structure d'un script

- JavaScript pur, pas de TypeScript. `await` au niveau racine.
- Commence par `export const meta = {...}`, un littéral pur : pas de variable, d'appel, de spread ni d'interpolation.
  - requis : `name`, `description`
  - optionnels : `whenToUse`, `phases: [{ title, detail, model }]`. Le `model` d'une phase est de l'affichage ; il ne choisit pas le modèle.
- Le corps n'a accès ni au filesystem, ni au shell, ni au réseau, ni à `require`, `process` ou `import()`. Un script qui contient `import()` échoue avant de démarrer.
- `console.log` est redirigé vers `log()`.
- Les agents font le travail (lecture, écriture, commandes) ; le script ne fait que coordonner.

## API

### agent(prompt, opts?)

Options : `label`, `phase`, `schema`, `model`, `effort`, `isolation`, `agentType`.

- Sans `schema` : renvoie le texte final de l'agent.
- Avec `schema` (JSON Schema, racine `type: 'object'`, `required` inclus dans `properties`) : l'agent doit appeler un outil `StructuredOutput`. La validation se fait à l'appel de l'outil et l'agent réessaie (5 échecs au plus). Renvoie l'objet validé. Pas de sortie structurée au final : exception, pas `null`. Schema invalide : exception.
- Renvoie `null` dans deux cas : l'utilisateur saute l'agent, ou erreur d'API terminale après les retries.
- `model` : alias `sonnet`, `opus`, `haiku`, `fable`. Sans `model` : modèle de la session. Aucun routage automatique.
- `effort` : `low`, `medium`, `high`, `xhigh`, `max`.
- `isolation` : `'worktree'` seulement. Worktree git neuf, supprimé s'il est resté inchangé ; création sérialisée.
- `agentType` : type de subagent personnalisé.
- `stallMs` règle le délai avant de redémarrer un agent silencieux (documentation officielle vérifiée le 2026-12-16). Le noyau reproduit ce comportement : même prompt, cinq relances au plus, outils et attente d’une limite d’usage exclus du délai (documentation vérifiée le 2026-12-18). La documentation ne donne pas de valeur par défaut ; la nôtre est de 20 minutes. [Redémarrage des agents silencieux](https://code.claude.com/docs/en/workflows#when-an-agent-stalls-and-restarts)

### pipeline(items, ...stages)

- Chaque item traverse toutes les étapes indépendamment, sans barrière entre les étapes.
- Signature d'une étape : `(prevResult, originalItem, index)`. Pour la première étape, `prevResult` est l'item.
- Une étape qui lève : l'item devient `null`, avec une ligne de log `pipeline[i] failed`. Une étape qui renvoie `null` : l'item s'arrête en silence.
- Renvoie toujours un tableau de même taille et dans le même ordre.

### parallel(thunks)

- Barrière : attend toutes les fonctions. Prend des fonctions, pas des promesses.
- Un échec devient `null` à sa position ; l'appel ne rejette jamais pour un seul élément.

### Autres

- `phase(title)`, `log(message)`.
- `args` : la valeur passée au lancement, telle quelle (objet structuré, pas une chaîne JSON). `undefined` si absente.
- `budget` : `{ total, spent(), remaining() }`, voir plus bas.
- `workflow(nameOrRef, args?)` : lance un autre workflow comme sous-étape. Un seul niveau d'imbrication. Partage les plafonds, le compteur d'agents et le budget du parent.

## Limites

- Concurrence locale : jusqu'à 16 agents, moins sur une machine avec peu de cœurs (internals : `clamp(cpus - 2, 2, 16)`). La description du Workflow tool d'une session du 2026-12-15 annonce 8. Un skill tiers cite une variable `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` (1 à 256, v2.1.269+) : non vérifié.
- 1 000 agents par run.
- 4 096 items par appel à `parallel()` ou `pipeline()`. Au-delà : erreur, pas de troncature.
- Pas d'input utilisateur en cours de run : seules les demandes de permission des agents peuvent le mettre en pause. Pour une validation entre deux étapes, deux workflows séparés.

## Déterminisme

- `Date.now()`, `Math.random()`, `Date()` et `new Date()` sans argument lèvent une erreur. `new Date(ms)`, `new Date(str)`, `Date.parse` et `Date.UTC` fonctionnent.
- Le temps et l'aléa passent par `args`. On horodate les résultats après le run.
- Claude Code fait aussi une vérification statique avant le lancement, pour les scripts passés en ligne.

## Reprise

- Journal append-only : une ligne `started`, puis une ligne `result` par agent lancé.
- Clé de cache chaînée : `"v2:" + sha256(clé précédente, prompt, options)`, avec les options `schema`, `model`, `effort`, `isolation`, `agentType`. `label` et `phase` n'entrent pas dans la clé.
- La "clé précédente" est celle de l'appel précédent **dans la même lignée** (par exemple l'étape 1 du même item dans un pipeline), pas celle de l'appel lancé juste avant. Mesuré sur Claude Code 2.1.347 le 2026-12-15 (`research/q3-journal/`). `internals.md` (2.1.187) décrivait un chaînage dans l'ordre global de lancement : le comportement a changé entre ces versions.
- Conséquence mesurée : la reprise à l'identique d'un pipeline à plusieurs étapes vient entièrement du cache, quel que soit l'ordre dans lequel les agents ont fini.
- Invalidation, d'après la description du tool : le premier appel qui a échoué ou ne correspond plus ("edited, added, removed, or in a different call order"), et tous ceux qui suivent, tournent en vrai. Non mesuré. Un appel refusé pour limite d'usage est relancé sans interrompre la réutilisation des suivants.
- Un agent en cours au moment de l'arrêt n'est pas sauvegardé.
- Claude Code limite la reprise à la session en cours.

## Budget

- `budget.total` vient d'une directive de l'utilisateur ("+500k") ; `null` si absente.
- `spent()` compte uniquement les tokens de sortie, sur un pool partagé par la conversation principale et tous les workflows du tour.
- Plafond dur, vérifié au lancement de chaque agent. Un agent déjà lancé va au bout : le total peut être dépassé.
- Au dépassement : `null` dans `parallel()` et `pipeline()` (avec une ligne de log), exception sur un `agent()` isolé.
- L'avertissement "Large workflow" (plus de 25 agents ou plus de 1,5 M tokens projetés) est purement indicatif : il ne met pas le run en pause.

## Directive de taille

Doc officielle :

| Valeur | Consigne envoyée à Claude |
| --- | --- |
| `unrestricted` | aucune (défaut) |
| `small` | moins de 5 agents |
| `medium` | moins de 15 agents |
| `large` | moins de 50 agents |

C'est un conseil au modèle qui écrit le script, pas un plafond appliqué. Le plafond de 1 000 agents s'applique toujours.

## Permissions

- Les agents d'un workflow tournent en mode `acceptEdits` et héritent de la liste d'outils autorisés, quel que soit le mode de la session.
- En mode non interactif (`claude -p`, Agent SDK) : pas de demande d'approbation au lancement ; les règles de permission s'appliquent sans confirmation.

## Sauvegarde et fichiers

- `.claude/workflows/` (projet, versionné) et `~/.claude/workflows/` (personnel). Lancement par `/<name>`. En cas de conflit de nom, le projet l'emporte.
- Plugins : dossier `workflows/` à la racine du plugin, ou champ `workflows` du manifeste.
- Un run écrit sous `~/.claude/projects/<projet>/<session>/` : un résumé `workflows/<runId>.json`, et dans `subagents/workflows/<runId>/` le journal `journal.jsonl` et un transcript par agent.

## Écarts avec les notes de départ

- Concurrence : pas une constante de 16 ; elle dépend des cœurs, et la description récente du tool annonce 8.
- Seuil `medium` : 15 dans la doc, 10 dans les notes (`open-questions.md`, Q10).
- Budget : Claude Code a bien un plafond dur, mais en tokens de sortie, à l'échelle du tour, sans granularité par workflow, phase ou agent.
- Cache de prompt des agents de workflow (TTL de 5 minutes par défaut, réglage `subagentPromptCacheTtl` pour 1 heure) et lancement échelonné du premier agent pour amorcer le cache : affirmés pendant le cadrage, absents des sources locales. Non vérifiés.
