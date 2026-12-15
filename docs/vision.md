# Vision

## L'idée

Dans Claude Code, un dynamic workflow est un script JavaScript qui pilote la boucle, à la place de l'agent : il lance des agents, les fait tourner en parallèle ou en pipeline, boucle jusqu'à convergence, fait vérifier les résultats par d'autres agents. C'est pertinent quand la tâche dépasse ce qu'un agent tient en contexte, ou quand la même étape doit s'exécuter sur de nombreux éléments.

Le projet reprend cette idée et l'ouvre :

- un runtime local, compatible avec le format Claude Code au départ, qui orchestre des harnais de tout type (Claude Code, Codex, OpenCode pour commencer) ;
- une app Mac pour créer, éditer visuellement, lancer et suivre ces workflows.

Le vrai produit est le runtime et ses contrats (format de script, interface avec les harnais, flux d'événements). L'app est un client parmi d'autres.

## Deux repos

- `workflow-runtime` (ce repo) : le gros du projet, construit en premier.
- `workflow-app` : l'app Mac, construite ensuite, qui passe uniquement par l'interface publique du runtime.

Forme visée (le détail de l'interface reste ouvert, voir `open-questions.md`) :

```
scripts .js  ->  runtime (CLI + API locale)  ->  harnais (Claude Code, Codex, OpenCode)
                        |
                        v  flux d'événements
                 app Mac, CLI, autres clients
```

## Ce que fait le runtime

- Exécuter des scripts au format Claude Code : `meta`, `agent`, `parallel`, `pipeline`, `phase`, `log`, `workflow`, `args`, `budget` (référence : `claude-code-compat.md`).
- Lancer chaque agent sur un harnais : Claude Code, Codex ou OpenCode.
- Configuration : harnais autorisés, modèles autorisés par harnais, clés API, endpoints personnalisés (y compris locaux).
- Permissions fines : une couche abstraite traduite vers chaque harnais, avec les trous signalés.
- Budget fin : au minimum un plafond total par workflow.
- Directives de taille (`unrestricted`, `small`, `medium`, `large`) transmises au builder.
- Reprise et replay déterministes d'un run.
- Sauvegarder les workflows et les retrouver.
- Skills : configurer des skills particuliers pour les agents.
- Outils exposés aux agents, notamment les serveurs MCP.
- Le builder : un agent dédié qui écrit les workflows, avec un skill qui lui donne un savoir-faire complet. Modèle au choix. Le besoin se précise dès le départ par des cases à cocher, dont "pose-moi des questions pour clarifier le besoin".

## Ce que fait l'app (résumé)

Vue graphique des agents, de leurs interactions et des boucles ; inspecteur d'agent modifiable à la volée (prompt, entrées, modèle, harnais, outils) ; terminal ou flux d'activité de chaque agent pendant un run ; bibliothèque des workflows sauvegardés. Le détail est dans le repo `workflow-app`.

## Plus tard

- Decision model : savoir si un dynamic workflow est vraiment pertinent pour une tâche.
- Comparaison de workflows.
- Juges exposés en MCP pour évaluer des workflows sur des critères précis, par exemple pour des boucles agentiques qui optimisent une fonction de coût.
- Une spec propre du format, au-delà de la compatibilité Claude Code.

## Cas d'usage de référence

Repris de la doc Claude Code. Ils serviront de premiers tests.

- Auditer de nombreux fichiers pour le même problème : un agent par fichier, puis vérification des conclusions. "audit every route handler under src/routes/ for missing authentication checks, and adversarially verify each finding before reporting it"
- Corriger jusqu'à ce qu'une vérification passe : vérificateur, correction, et on recommence jusqu'au succès ou à l'absence de progrès. "run tsc --noEmit and keep fixing the reported errors until the type check passes or two rounds in a row make no progress"
- Migrer de nombreux fichiers en parallèle, chacun dans une copie isolée, puis vérifier chaque résultat. "migrate every component under src/components/ from JavaScript to TypeScript, working on each file in its own isolated copy"
- Examiner chaque fichier modifié et écrire un résumé : un examinateur par fichier, puis un agent qui classe et déduplique. "review every file changed in this PR for correctness issues, then merge the per-file findings into one ranked summary"
- Rechercher un sujet à travers de nombreuses sources, puis synthétiser. "research how our three competitors handle rate limiting: read their public docs and recent changelog entries in parallel, then compare the approaches"
- Chercher par rounds jusqu'à ce que la liste cesse de grossir. "find flaky tests in this repo: run the suite repeatedly, record which tests fail intermittently, and stop once two rounds in a row find nothing new"

Exemple minimal de script :

```js
export const meta = {
  name: 'audit-routes',
  description: 'Audit every route handler for missing auth checks',
}

const found = await agent('List every .ts file under src/routes/.', {
  schema: { type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } },
})

const audits = await pipeline(found.files, file =>
  agent(`Audit ${file} for missing authentication checks.`, { label: file }),
)

return audits.filter(Boolean)
```

## Vocabulaire

- Dynamic workflow (DW) : script JS qui orchestre des agents.
- Run : une exécution d'un workflow.
- Harnais : l'outil agentique qui fait tourner un agent (boucle d'outils, édition de fichiers, shell) : Claude Code, Codex, OpenCode.
- Adaptateur (ou executor) : la couche du runtime qui parle à un harnais.
- Journal : la trace des résultats d'agents d'un run, qui sert à la reprise.
- Builder : l'agent qui écrit les workflows.
- Directive de taille : le nombre d'agents visé, donné au builder.
