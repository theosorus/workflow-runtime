# workflow-runtime

Runtime de dynamic workflows, compatible avec le format de Claude Code, qui orchestre plusieurs harnais. Contexte complet : `docs/vision.md`.

## Statut

Noyau, journal D15 et adaptateurs Claude Code, Codex et OpenCode en place (D16 à D19). TypeScript (D13), Node et CLI `dw`. Avant d'écrire du code, de créer un projet (package.json, tsconfig) ou d'ajouter une dépendance, vérifier que la question correspondante est tranchée dans `docs/decisions.md`. Sinon, la poser à l'utilisateur.

## Où est quoi

- `docs/decisions.md` : décisions prises. Elles font foi.
- `docs/open-questions.md` : tout ce qui n'est pas décidé, y compris les propositions déjà discutées. Une proposition n'est pas une décision.
- `docs/claude-code-compat.md` : comportement de référence du format Claude Code.
- `docs/harnesses.md` : Claude Code, Codex, OpenCode.
- `docs/prior-art/` : analyses des projets existants (dont `@fish59fish/dynamic-workflows`).
- `docs/idees-a-reprendre.md` : idées à reprendre ; la consulter avant de construire une partie du runtime.
- `research/` : expériences qui ont servi à trancher une question (par exemple Q3). Pas du code du runtime.

Quand une question est tranchée avec l'utilisateur : la retirer de `open-questions.md` et l'ajouter à `decisions.md` avec la date et la raison.

## Règles du projet

1. Le runtime est le nôtre. Il ne pilote pas le runtime de Claude Code : il exécute lui-même les scripts et lance les harnais.
2. Compatibilité Claude Code : un script de workflow Claude Code valide tourne sans modification. Nos extensions sont additives (nouvelles options, nouveaux champs) et ne changent jamais le sens d'une option existante.
3. Harnais de la V1 : Claude Code, Codex, OpenCode, rien d'autre. Le code propre à un harnais reste dans son adaptateur.
4. L'utilisateur configure les harnais autorisés et, pour chacun, les modèles autorisés. Un run ne peut pas utiliser un harnais ou un modèle non autorisé.
5. Permissions : une couche abstraite unique, traduite vers chaque harnais. Ce qu'un harnais ne sait pas appliquer est signalé explicitement, jamais ignoré en silence.
6. Déterminisme : dans un script, `Date.now()`, `Math.random()` et `new Date()` sans argument lèvent une erreur. Le temps et l'aléa passent par `args`. Un run relancé refait exactement les mêmes appels.
7. Le script JS est la source de vérité d'un workflow. Une modification faite depuis une UI se traduit en modification du script.
8. Le runtime ne dépend d'aucune UI. Ce dont un client a besoin passe par l'interface publique (CLI, API locale, flux d'événements), utilisable par n'importe quel client.
9. Le decision model (faut-il un workflow pour cette tâche ?) est pour plus tard : ne pas le construire maintenant.

## Faits externes

Claude Code, Codex et OpenCode changent vite. Toute affirmation sur leur comportement, leurs options ou leurs versions cite sa source et sa date de vérification. Ne pas deviner une API : la lire.

`../workflow-skill/` contient du matériel de référence. `workflow-author/references/internals.md` y est issu du reverse engineering du binaire Claude Code : s'en servir pour comprendre le comportement, ne jamais en recopier le code.

## Langue

Docs et échanges en français, identifiants de code en anglais.
