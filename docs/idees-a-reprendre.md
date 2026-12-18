# Idées à reprendre

Bonnes idées repérées dans des projets existants, à reprendre quand on construira la partie concernée. On repart de zéro (D14) : on reprend des idées, pas une base de code.

## Source : @fish59fish/dynamic-workflows

Version 0.1.0, licence MIT. Analyse complète : `prior-art/fish-dynamic-workflows.md`. Le dépôt GitHub n'est plus en ligne ; le code reste disponible sur npm (`npm pack @fish59fish/dynamic-workflows@0.1.0`, shasum `8137d966427c54d37cf0d579d9e6d6959e776d7f`), sources TypeScript incluses dans `src/`. En cas de copie de code, garder la notice MIT et créditer.

### Persistance des runs

- Écriture atomique du fichier de run, avec une copie de secours (`.bak`) pour récupérer après un crash. `src/run-persistence.ts`, `src/fs-persistence.ts`
- Un bail (lock) entre processus : deux processus ne peuvent pas exécuter le même run.
- Dossiers en 0700 et fichiers en 0600 : ils contiennent prompts et sorties complets.
- Au redémarrage, un run resté `running` devient `paused` et peut être repris.
- Rétention bornée : les runs terminés sont plafonnés sur disque (300 par projet) et en mémoire (20). `src/workflow-manager.ts`

### Serveur local et clients

- Un seul propriétaire par projet. Il écrit un descripteur (`runtime.json` : PID, adresse, version du protocole, jeton) ; les autres commandes CLI le trouvent et lui envoient leurs demandes, parce que c'est lui qui tient les processus et les `AbortController`. `src/standalone-runtime.ts`, `src/standalone-client.ts`
- Loopback uniquement, jeton bearer aléatoire, en-têtes de sécurité, taille des requêtes bornée. `src/standalone-server.ts`
- Le snapshot persisté fait foi ; SSE (avec numéro de séquence) n'est qu'une accélération. Après une déconnexion, le client se reconstruit depuis une vue d'ensemble légère plus le détail du run sélectionné.
- Une version de protocole partagée par le descripteur, l'API HTTP, l'état et SSE. `src/standalone-contract.ts`

### Cycle de vie d'un run

- Reprise et fork distincts : la reprise continue un run en pause ou en échec sous le même identifiant ; le fork crée une révision d'un run terminé, sans toucher à l'original. `src/workflow-manager.ts`
- Reprise avec un script modifié (`resume --script revised.js`).
- À la reprise, les limites du run (agents max, concurrence, retries, timeout) et le budget déjà dépensé sont conservés : on ne remet pas le compteur à zéro en mettant en pause.
- Reprise automatique après une limite d'usage du fournisseur : le run passe en pause (pas en échec), un timer relance avec backoff exponentiel et un nombre de tentatives plafonné. Le module ne passe que par l'API publique du gestionnaire de runs. `src/usage-limit-scheduler.ts`, `classifyProviderLimit` dans `src/errors.ts`

### Validation humaine en cours de run

- `checkpoint(prompt, { kind, choices, default, headless, timeoutMs })` : confirmation, saisie libre ou choix. La réponse est journalisée et rejouée à la reprise. Sans UI, une politique déclarée s'applique (valeur par défaut ou abandon) : un run détaché ne reste jamais bloqué. Les options entrent dans le hash d'identité. Réponse possible à Q9. `src/workflow.ts`

### Identité des appels et journal

- Le hash d'identité d'un appel inclut la version du protocole de l'adaptateur (un changement d'adaptateur invalide le cache) et la définition résolue de l'agentType (modifier la définition invalide aussi). `hashAgentCall` dans `src/workflow.ts`
- Le registre des agentTypes est figé une fois par run, pour qu'une modification en cours de run ne change pas le comportement.
- Attention : leur clé par rang de lancement est la faiblesse mesurée en Q3 (`research/q3-journal/`). Ne pas la reprendre ; voir D15.

### Erreurs et retries

- Codes d'erreur stables, avec une distinction récupérable / non récupérable. `src/errors.ts`
- Retries par agent, seulement sur les erreurs récupérables.
- `required: true` : lever une erreur au lieu de renvoyer `null` quand un agent échoue après ses retries.
- Un agent qui ne renvoie aucun texte est traité comme une erreur récupérable.

### Adaptateurs

- Usage normalisé : input, output, total, coût, cache lu, cache écrit. Pour Claude en `stream-json`, dédoublonner les snapshots cumulés par identifiant de message. `src/executor.ts`, `src/claude-code-harness.ts`
- Parsing de référence : `claude -p --output-format stream-json`, `codex exec --json`, schema passé à Codex par fichier (`--output-schema`). `src/claude-code-harness.ts`, `src/codex-harness.ts`
- Arrêt d'un processus en deux temps (terminate puis kill, avec délais de grâce). `src/cli-harness.ts`
- Adaptateurs chargés à la demande : installer le runtime ne demande pas tous les harnais. Une commande `doctor` vérifie chaque harnais séparément. `src/standalone-cli.ts`

### Builder et qualité

- Un harnais d'évaluation du skill d'écriture : des scénarios où un modèle écrit, édite, relit et débogue des workflows, avec les preuves enregistrées (prompts, scripts, appels, topologie, résultats). C'est la base pour évaluer notre builder. `src/workflow-comprehension.ts`, `src/workflow-authoring-coverage.ts`
- Mesure de la taille du contexte que le skill fait consommer. `src/workflow-context-measurement.ts`
- Un contrat de capacités exécutable, qui génère la doc et vérifie à chaque release que doc et code sont alignés. `src/workflow-capability-contract.ts`, `src/workflow-release-gate.ts`
- Des helpers de qualité : `verify`, `judgePanel`, `loopUntilDry`, `completenessCheck`, `retry`, `gate`. Utiles, mais à ne pas exposer comme globals : un script qui les utilise ne tourne plus dans Claude Code. Plutôt des sous-workflows appelés par `workflow()`, ou un espace de noms clairement marqué comme extension.
- Des workflows intégrés qui serviront d'exemples et de tests : deep-research, adversarial-review, multi-perspective, code-review, codebase-audit. `src/builtin-workflows.ts`

### À ne pas reprendre

- Le choix du modèle par `meta.phases[].model` (contraire à la compatibilité Claude Code).
- Une liste de harnais fermée dans un type union.
- Des budgets seulement indicatifs.
- Le retrait de `ANTHROPIC_BASE_URL` par défaut : chez nous, les endpoints personnalisés sont une fonctionnalité.

## Source : microsoft/Agensh

Version 1.5 (2026-12-15, commit `b1b4a11`), licence MIT, lue le 2026-12-18. Analyse : `prior-art/agensh.md`. Leur architecture (pas d'orchestrateur, pile Docker, runs de plusieurs heures) ne se reprend pas ; ces mécanismes, si.

### Fiabilité des agents

- Gardien de silence : un agent qui ne produit plus aucun événement depuis N minutes est interrompu, puis tué s'il ne s'arrête pas dans le délai de grâce, et on lui dit pourquoi. C'est le silence qui compte, pas la durée totale : un long tour actif n'est pas bloqué. Valeurs par défaut chez eux : 20 min de silence, 60 s de grâce, un marqueur d'activité au plus toutes les 5 s. Chez nous, aucun délai par agent n'existe aujourd'hui. `skills/library/silence_watchdog.py`, `core/agent/acp_events.py`
- Versions de harnais vérifiées : une table des versions avec lesquelles chaque adaptateur a été testé, une vérification qui nomme la version installée quand elle en diffère, et la version exacte inscrite dans le run. Nos adaptateurs dépendent du comportement interne de versions précises, par exemple OpenCode 1.18.31. `VERIFIED_VERSIONS` dans `core/agent/harness_config.py`, `check_harness.py`
- Pas de sous-agents natifs dans un worker. Chez Claude Code, l'outil `Agent` est exclu et un hook refuse les skills en `context: fork`. Chez Codex, les outils multi-agents natifs sont désactivés. C'est le harnais d'orchestration qui garde la main sur l'isolation, le budget et la visibilité. Chez nous, un agent sans liste d'outils garde l'outil `Agent` de Claude Code. `core/agent/README.md`, `core/agent/claude/skill_guard.py`

### Budget

- Prévenir avant de couper : à 90 % du budget, chaque agent est prévenu ; à 100 %, le run passe en pause (reprenable) ou en finalisation, au choix. Chez nous, le dépassement lève une erreur et abandonne les agents restants. C'est une piste pour Q12. `skills/library/token_budget.py`

### Qualité des résultats

- Preuve exigée : un résumé de correction doit avoir la forme `files= | idea= | evidence=`. Un contrôle de texte déterministe refuse une preuve absente ou de remplissage (« tbd », « should work », « looks right », « unverified »). Un `FAIL` (hypothèse réfutée) est présenté aux agents comme la note la plus utile, parce qu'elle évite aux autres de la retenter. Ces règles peuvent s'appliquer aux schemas des agents correcteurs et vérificateurs écrits par le builder. `core/board-service/verifier.py`, `shared_lessons.py`

### Plus tard, à mesurer avant de construire

- Contexte partagé entre agents parallèles d'un même run : des notes courtes et typées (`FACT`, `FAIL`, `CLAIM`), en ajout seul, exposées par un serveur MCP. Utile quand plusieurs agents explorent le même problème. Inutile quand le script découpe déjà le travail, avec un agent par fichier. `core/board-service/`, `core/agent/mcp/board.cjs`
- Parler à un agent en cours de tour, quel que soit le harnais : un wrapper MCP ajoute le message au prochain résultat d'outil. C'est la technique qui permettrait d'envoyer une consigne depuis l'app sans arrêter l'agent. `core/agent/mcp/notice_shim.cjs`
