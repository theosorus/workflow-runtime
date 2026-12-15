# Décisions

Ce qui est décidé. Une décision ne change que par une nouvelle entrée datée qui la remplace. Les propositions encore en discussion sont dans `open-questions.md`.

## D1. Le runtime est le nôtre

2026-12-15. Le runtime exécute lui-même les scripts et lance les harnais. Il ne pilote pas le runtime de Claude Code.

Raison : piloter Claude Code en ferait l'exécuteur de chaque agent. On perdrait le choix du harnais par agent, le budget strict et l'observation du run de l'intérieur.

## D2. Compatible avec le format Claude Code, au moins au début

2026-12-15. Un script de workflow Claude Code tourne sans modification. Une spec propre au projet viendra peut-être ensuite.

Raison : le but est de reprendre l'idée des workflows de Claude Code et de l'ouvrir. Référence : `claude-code-compat.md`.

## D3. Deux repos : runtime et app

2026-12-15. `workflow-runtime` (le gros du projet, construit en premier) et `workflow-app` (l'app Mac, construite ensuite).

Raison : l'app est un client parmi d'autres. Un runtime enfermé dans l'app serait inutilisable sans elle, ce qui contredit l'idée d'ouvrir.

## D4. Trois harnais en V1

2026-12-15. Claude Code, Codex, OpenCode. Rien d'autre pour commencer.

## D5. Harnais et modèles autorisés configurables

2026-12-15. L'utilisateur choisit quels harnais sont disponibles et, pour chacun, quels modèles. Ni le builder ni un run ne peuvent en sortir.

## D6. Permissions : une couche abstraite, des trous visibles

2026-12-15. Les permissions et la comptabilité des tokens ne s'expriment pas pareil d'un harnais à l'autre (par exemple `allowedTools` côté Claude, modes de sandbox côté Codex). La gestion fine des permissions est une couche abstraite traduite vers chaque harnais. Ce qu'un harnais ne sait pas appliquer est signalé, jusque dans l'UI.

## D7. Budget fin

2026-12-15. Au minimum un plafond total par workflow. Unité et granularité plus fine : `open-questions.md`, Q11 et Q12.

## D8. Directives de taille

2026-12-15. Quatre valeurs : `unrestricted` (pas de consigne), `small`, `medium`, `large`. Seuils exacts à confirmer : `open-questions.md`, Q10.

## D9. Le builder

2026-12-15. La création assistée par IA passe par un agent dédié, doté d'un skill qui lui donne un savoir-faire complet sur l'écriture de workflows. L'utilisateur choisit son modèle. Le besoin se précise dès le départ par des cases à cocher, dont une option "pose-moi des questions pour clarifier le besoin".

## D10. Le script JS est la source de vérité

2026-12-15. Derrière chaque workflow il y a le script JS qui le pilote. Une modification faite dans l'interface modifie le script.

## D11. Déterminisme

2026-12-15. Découle de D2. Dans un script, `Date.now()`, `Math.random()` et `new Date()` sans argument lèvent une erreur. Le temps passe par `args`. Un run relancé refait les mêmes appels.

## D12. Local, avec une app Mac

2026-12-15. Tout tourne en local. Le client principal est une app Mac.

## D13. TypeScript

2026-12-15. Le runtime est écrit en TypeScript. Plateforme d'exécution et forme de distribution : `open-questions.md`, Q1.

## Reporté

- R1. Decision model (savoir si un workflow est pertinent pour une tâche) : second temps.
- R2. Comparaison de workflows, juges exposés en MCP, boucles d'optimisation d'une fonction de coût : à terme.
- R3. Spec propre du format : plus tard, si on pousse l'idée au-delà de la compatibilité Claude Code.
