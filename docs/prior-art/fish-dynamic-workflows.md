# Analyse : @fish59fish/dynamic-workflows

Lu le 2026-12-15 : version 0.1.0 (la seule publiée), depuis le tarball npm, qui contient les sources TypeScript (`src/`). Le dépôt indiqué (github.com/fish0710/dynamic-workflows) répond "Repository not found" à cette date, et les tests ne sont pas dans le paquet.

## En bref

Un runtime sérieux et bien construit, mais bâti autour de Pi : c'est une extension Pi à laquelle on a ajouté un CLI autonome et deux adaptateurs CLI (Codex, Claude Code). Il couvre bien l'exécution durable (journal, reprise, fork, checkpoints humains, serveur local, dashboard). Il ne couvre pas ce qui fait le cœur de ce projet : l'édition visuelle, les permissions, MCP et skills par agent, OpenCode, le budget strict, la comparaison de workflows.

## Origine

- Fork de QuintinShaw/pi-dynamic-workflows, lui-même dérivé de Michaelliv/pi-dynamic-workflows. Licence MIT.
- Un seul mainteneur, une seule version publiée, dépôt introuvable.
- Dépendances : acorn, typebox, yaml. Pi (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) en peer optionnel. Node 20.11 ou plus.

## Ce qu'il fait

- Format : `agent`, `parallel`, `pipeline`, `phase`, `log`, `workflow`, `args`, `budget`, plus des globals à lui : `verify`, `judgePanel`, `loopUntilDry`, `completenessCheck`, `retry`, `gate`, `checkpoint`, `cwd`, `process.cwd()`.
- Options d'agent en plus de Claude Code : `executor` (`pi`, `codex` ou `claude-code`), `tier` (`small`, `medium`, `big`, modèles Pi), `timeoutMs`, `retries`, `required`.
- Scripts exécutés dans `node:vm`, avec `Date.now`, `Math.random` et `new Date()` neutralisés. Présenté explicitement comme "pas une frontière de sécurité".
- Journal : clé = rang de lancement de l'appel (`callIndex`) + hash d'identité (prompt, modèle, executor, version du protocole de l'adaptateur, tier, phase, agentType et sa définition, schema). Le plus long préfixe inchangé est rejoué.
- Reprise durable entre processus, pas limitée à la session comme dans Claude Code. `resumeFromRunId` continue un run en pause ou en échec ; `forkFromRunId` crée une révision d'un run terminé sans le modifier ; `resume --script revised.js` reprend avec un script modifié.
- `checkpoint()` : validation humaine en cours de run (confirm, input, select), journalisée et rejouée, avec un comportement déclaré quand il n'y a pas d'UI.
- Budgets : `tokenBudget` par run et `phase(title, { budget })`. Ce sont des portes souples, vérifiées avant chaque appel.
- Coût réel par agent : tokens d'entrée, de sortie, de cache, coût en dollars.
- Serveur local : un seul propriétaire par projet (descripteur `runtime.json`, bail entre processus), HTTP et SSE, loopback uniquement, jeton bearer, fichiers en mode 0600. Le snapshot persisté fait foi ; SSE n'est qu'une accélération.
- Dashboard web : phases, agents, executor, modèle, état, usage, prompt et sortie complets, checkpoints, pause, reprise, arrêt.
- Reprise automatique après une limite d'usage du fournisseur (backoff, nombre de tentatives plafonné).
- Worktrees git, concurrence plafonnée à 16, 1 000 agents par run.
- Workflows intégrés : deep-research, adversarial-review, multi-perspective, code-review, codebase-audit.
- Un harnais d'évaluation ("comprehension") qui fait écrire, éditer, relire et déboguer des workflows à un modèle, et enregistre les preuves (prompts, scripts générés, appels, topologie, résultats).

## Les adaptateurs

- Claude Code : `claude -p --output-format stream-json --no-session-persistence`. Par défaut : `--safe-mode` (désactive personnalisations, plugins, hooks, MCP et workflows), outils fixés à Read, Write, Edit, Bash, LSP, `--permission-mode auto`. `bypassPermissions` est refusé. `ANTHROPIC_BASE_URL` est retiré de l'environnement, sauf option contraire.
- Codex : `codex exec --json --ephemeral --sandbox workspace-write`, schema passé par fichier (`--output-schema`). Écrit contre Codex CLI 0.145.0.
- Un processus neuf par agent. L'historique et l'usage ne sont connus qu'à la fin du processus.
- Contrat : `run({ prompt, cwd, model, schema, signal, env, label, onUsage })`. Pas d'outils, de permissions, de MCP, de skills ni de budget dans la requête. Les capacités déclarées sont statiques et presque identiques pour les trois harnais.
- `type WorkflowExecutor = "pi" | "codex" | "claude-code"` : liste fermée. Ajouter un harnais demande de modifier le cœur.
- Leur propre doc désigne le Claude Agent SDK et le Codex App Server comme les adaptateurs plus riches visés (événements natifs, reprise de session). Non faits.

## Écarts avec le format Claude Code

Chacun contredit notre règle de compatibilité (D2 : extensions additives, jamais de changement de sens).

- `meta.phases[].model` choisit le modèle de la phase. Dans Claude Code, c'est de l'affichage.
- La phase entre dans le hash d'identité. Dans Claude Code, non.
- Les globals en plus (`verify`, `judgePanel`, `checkpoint`...) rendent un script non portable vers Claude Code dès qu'il les utilise.
- `budget` : plafond souple configuré par run, là où Claude Code a un plafond dur à l'échelle du tour.

## Ce qu'il ne fait pas

- Pas de graphe : le dashboard montre des listes et une chronologie de phases. Aucune édition d'agent depuis l'interface : on modifie le script, puis `resume --script`.
- Pas de couche de permissions : un réglage fixe par adaptateur, pas par agent, et rien ne signale ce qu'un harnais n'applique pas.
- MCP et skills : lus mais ignorés dans les définitions d'agents, et désactivés pour Claude Code (safe mode).
- Pas d'OpenCode : il n'apparaît que comme fournisseur de modèles pour Pi.
- Pas de budget strict : portes souples avant appel, usage connu à la fin de l'agent, pas d'arrêt en cours d'agent.
- Pas de configuration des harnais et modèles autorisés. Endpoint personnalisé pour Claude seulement via une option d'adaptateur.
- Pas de comparaison entre runs ni de banc d'essai : `judgePanel` juge des tentatives à l'intérieur d'un même run.
- Pas d'OpenTelemetry : protocole d'événements maison.
- Builder : ni formulaire de cadrage ni directives de taille ; la création se déclenche par mot-clé dans Pi.

## Un point de fond sur le journal

Ici, l'identité d'un appel dépend de son rang de lancement. Dans un `pipeline()` à plusieurs étapes, l'étape 2 d'un item part quand son étape 1 se termine : l'ordre des appels d'étape 2 dépend des temps de réponse. À la reprise, les rangs ne correspondent plus et le premier écart invalide tout ce qui suit.

Mesuré sur leur vrai moteur avec un faux harnais : la reprise à l'identique d'un pipeline de 2 étapes relance 5,8 agents sur 12 en moyenne, et 11,8 sur 18 pour 3 étapes. Claude Code avait le même défaut en 2.1.187 et l'a corrigé depuis (chaînage par lignée, mesuré en 2.1.347). Détail : `research/q3-journal/README.md`.

## Ce qu'on peut reprendre

Licence MIT : réutilisable avec attribution.

- Le stockage durable : écriture atomique avec sauvegarde, bail entre processus, permissions 0600, passage de `running` à `paused` au redémarrage.
- Le serveur : un propriétaire par projet, loopback et jeton, snapshot qui fait foi, SSE comme accélération.
- `checkpoint()` journalisé avec sa politique sans UI, et la distinction entre reprise et fork.
- Un hash d'identité qui inclut la version du protocole de l'adaptateur et la définition de l'agentType.
- La reprise automatique après une limite d'usage.
- Le parsing de `stream-json` (Claude) et de `exec --json` (Codex), comme référence.
- L'idée du harnais d'évaluation, pour tester le skill du builder.

## Où se situe la valeur ajoutée de ce projet

1. L'éditeur visuel graphe et script : rien de comparable ici.
2. Un contrat Executor ouvert et riche : permissions, outils, MCP, skills et budget dans la requête ; capacités déclarées et vérifiées avant le run ; registre ouvert à d'autres harnais ; adaptateurs SDK avec événements en streaming plutôt qu'un CLI lancé une fois.
3. Des permissions par agent, traduites pour chaque harnais, avec les trous visibles.
4. Un budget strict : usage en streaming, arrêt en cours d'agent, plafonds par run, phase et agent.
5. OpenCode, et la gouvernance : harnais et modèles autorisés, endpoints, clés.
6. Un journal robuste aux temps de réponse (comme le Claude Code actuel), dont chaque entrée porte l'identité de son nœud dans le graphe, et qui ne relance que ce qui dépend vraiment d'un agent modifié quand celui-ci est en lecture seule (D15).
7. Une compatibilité stricte avec Claude Code, prouvée par une suite de conformité, avec des extensions clairement séparées.
8. La comparaison de workflows et les juges, que personne ne fait.

## Recommandation (Q2)

Ne pas en faire la base du runtime : cœur centré sur Pi, liste d'executors fermée, adaptateurs CLI lancés une fois, budgets souples, écarts de compatibilité, dépôt introuvable et un seul mainteneur. Écrire notre runtime (D1) et reprendre les idées et morceaux listés plus haut, avec attribution.
