# Concevoir de bons workflows : ce que le Builder applique

Lu le 2026-12-18. Cette note relie chaque règle de la compétence du Builder (`src/cli/builder-skill.ts`) à sa source. Les règles se vérifient avec le banc d’essai `scripts/eval-builder.ts` (voir plus bas).

## Sources

- Documentation officielle des dynamic workflows de Claude Code, copie dans `../workflow-skill/dynamic-workflows/vendor/anthropic-dynamic-workflows.md` : quand un workflow est utile, reprise d’un run (un agent interrompu repart de zéro, des agents courts conservent plus de travail), directives de taille (moins de 5, 15 ou 50 agents).
- Compétence `workflow-author` et catalogue de patterns (`../workflow-skill/workflow-author/SKILL.md`, `../workflow-skill/dynamic-workflows/reference/patterns.md`, d’après « Dynamic Workflow Design Patterns », zircote, juillet 2026) : pipeline par défaut, barrière justifiée, éclaireur puis travailleurs, vérification contradictoire, convergence vers une commande qui passe, recherche jusqu’à épuisement, contrat structuré, intégration des worktrees, anti-patterns (agent monolithique, abus de barrière, texte libre, boucle non bornée).
- Anthropic, « How we built our multi-agent research system » (13 juin 2025) : chaque sous-agent reçoit un objectif, un format de sortie, des indications d’outils et de sources, et des limites claires ; sans cela, travail en double et trous. Règles de dimensionnement explicites (1 agent pour un fait, 2 à 4 pour une comparaison, plus de 10 pour une recherche complexe). Résultats compacts, artefacts plutôt que tout faire transiter par l’orchestrateur. Évaluer tôt sur une vingtaine de cas réalistes : les effets d’un changement de prompt sont grands au début.
- Anthropic, « Effective context engineering for AI agents » (29 septembre 2025) : le contexte est une ressource finie qui se dégrade quand elle grossit ; prompt à la bonne altitude (heuristiques fortes plutôt que logique rigide ou vague), sections distinctes, exemples canoniques plutôt qu’une liste de cas limites, récupération juste à temps, sous-agents qui rendent un résumé condensé.
- Anthropic, « Building effective agents » (19 décembre 2024) : la solution la plus simple d’abord ; enchaînement, routage, parallélisation (découpage, vote), orchestrateur et travailleurs, évaluateur et optimiseur.
- Anthropic, guide « Prompting best practices » (platform.claude.com) et « Best practices » de Claude Code (code.claude.com), sans date affichée : instructions explicites avec leur raison, dire quoi faire plutôt que quoi éviter, données longues en tête et entre balises, donner une vérification exécutable plutôt qu’un « vérifie ton travail », demander des preuves, ne pas sur-construire, ne pas adapter le code aux tests.
- Cognition, « Don’t build multi-agents » (12 juin 2025) : les actions portent des décisions implicites, et des décisions contradictoires donnent de mauvais résultats. D’où le contrat commun décidé avant le travail parallèle et les périmètres disjoints.
- Lyu, Yin, Zhang, « When Are Parallel Subagents Effective for Coding? » (arXiv 2611.33893, résumé seulement) : les sous-agents parallèles aident quand un agent seul arrête de vérifier trop tôt, quand une longue session modifie sans progresser, ou quand le travail est modulaire ; sinon ils ajoutent surtout du coût. D’où la règle « un seul agent quand la tâche ne se découpe pas ».
- Mesures sur notre propre run de traduction (2026-12-18, OpenCode et Mistral) : deux agents chargés chacun d’environ 50 fichiers ont fait 135 à 200 appels au modèle, avec 200 000 à 350 000 jetons de contexte par appel, soit 7 à 38 secondes par appel ; la moitié du travail a été refaite après les interruptions.

## Ce que la compétence demande, et pourquoi

| Règle | Source principale |
|---|---|
| Un workflow se justifie par la couverture, la confiance ou l’échelle ; sinon un agent | workflow-author, Building effective agents, arXiv 2611.33893 |
| Proportionner le nombre d’agents à la tâche | Multi-agent research system, doc Claude Code (tailles) |
| Cinq questions avant d’écrire : éléments, contrat commun, forme, vérification, retour | workflow-author (recette), Cognition (contrat) |
| pipeline par défaut, barrière justifiée | patterns (Streaming Pipeline, Barrier Abuse) |
| Formes canoniques avec code : éclaireur et vérification, convergence vers une commande, épuisement, validation en deux workflows | patterns, evals de dynamic-workflows |
| Consigne d’agent complète : objectif, périmètre, contexte, méthode, critère de fin, format, preuve | Multi-agent research system, Prompting best practices |
| Données d’amont en fin de prompt, entre balises, comme données | Prompting best practices (contenus longs, balises) |
| Schema sur tout résultat réutilisé ; réponses compactes ; chemins plutôt que contenus | patterns (Structured Output Contract, Context Flood), Context engineering |
| Plusieurs agents étroits plutôt qu’un agent qui lit tout | Context engineering, mesures du run de traduction, doc Claude Code (reprise) |
| Écrivains parallèles à périmètres disjoints ; un seul propriétaire par fichier partagé | Cognition, workflow-author (intégration) |
| Worktree : rendre le diff et l’intégrer | workflow-author (worktree edits do not merge back) |
| Commande qui réussit comme porte de sortie ; vérificateur indépendant qui réfute | workflow-author (Test Gate, Adversarial Verify), Claude Code best practices |
| Boucles bornées avec détection d’absence de progrès ; null filtrés ; résultat utile en échec partiel | patterns (Unbounded Loop, Null-Tolerant Collection) |
| Expliquer la forme choisie, le nombre d’agents et ce qui peut coûter | Multi-agent research system (transparence), Building effective agents |
| Relecture finale du script contre une liste courte | Prompting best practices (vérifier contre des critères précis) |

## Évaluer le Builder

`scripts/builder-evals.json` contient onze demandes réalistes : audit avec vérification contradictoire, migration en worktrees, convergence `tsc`, tests instables, revue de branche, recherche multi-sources, internationalisation de ce projet, tâche triviale, validation en cours de route, fonctionnalité avec tests, modification d’un script existant. Chaque cas porte ce qu’un bon workflow doit contenir et des contrôles par expressions régulières. `scripts/eval-builder.ts` les envoie à un Builder réel par `dw builder`, garde chaque réponse et affiche les contrôles. Les contrôles ne voient que la forme : relire aussi les scripts produits.
