# Agensh (Microsoft)

Dépôt `microsoft/Agensh`, version 1.5 du 2026-12-15 (commit `b1b4a11`), licence MIT. Papier : « Agensh: Scaling Organizational Intelligence to 1,024 Agents » (arXiv 2609.26781). Lu le 2026-12-18 : README, `core/`, `skills/`, papier.

## Ce que c'est

Un harnais multi-agents sans orchestrateur central. Des workers identiques (même prompt, seul l'identifiant change) bouclent chacun : lire le contexte, revendiquer une sous-tâche (CLAIM), agir, vérifier, fusionner sur `main`, recommencer. Ils se coordonnent par trois services :

- un espace de travail partagé : un Gitea, avec branches, PR et issues ;
- une messagerie : un Mattermost, avec un canal d'équipe livré en début de tour et des messages directs livrés pendant le tour ;
- un contexte partagé (repris de DeLM) : des notes typées et courtes (`FACT`, `OBSERVED`, `FAIL`, `CLAIM`, `PATCH_SUMMARY`, `SUGGESTION`), en ajout seul, avec recherche booléenne sur tout l'historique.

Chaque worker tourne dans un conteneur Docker, sur l'un des quatre harnais pris en charge : Copilot, Codex, Claude Code ou Pi. Un proxy de modèle compte les tokens et filtre le réseau.

Une couche de « skills d'organisation » réagit à des événements, soit côté agent (début et fin de session, de tour, d'appel d'outil), soit côté serveur (fusion sur `main`, nouvelle note, horloge). C'est là que vivent les relances, les gardiens, le budget, les testeurs indépendants et la revue par les pairs.

## Résultats annoncés

- Sur les 5 tâches les plus dures de ProgramBench, 6 h de budget, sans Internet : le taux moyen de tests passés va de 19,31 % avec 1 agent à 28,78 % avec 128 agents. Sur Pandoc, il atteint 55,06 % avec 1 024 agents.
- Version 1.5 : à agent-heures égales (96), 16 agents battent 1 agent sur la frontière coût/performance comme sur la frontière temps/performance. Les tests ont été faits avec Claude Opus 5.5 et GPT 6.1 Sol.
- Avec la taille de l'équipe, les traces montrent l'apparition de spécialisations (intégrateurs, relecteurs attitrés) et de protocoles d'intégration que les agents négocient entre eux.

## Ce qui se transpose chez nous

Notre produit et le leur ne visent pas la même chose :

| | Nos workflows | Agensh |
|---|---|---|
| Orchestration | Un script déterministe, visible et éditable en graphe | Aucun orchestrateur : les agents s'organisent seuls |
| Exécution | Sur un Mac | Une pile Docker |
| Durée des runs | Quelques minutes | Des heures |
| Nombre d'agents | Quelques-uns | Des dizaines à des milliers |

Leur architecture ne se reprend donc pas. En revanche, plusieurs mécanismes se transposent ; ils sont listés dans `idees-a-reprendre.md`.

| Mécanisme | Où le lire |
|---|---|
| Gardien de silence | `skills/library/silence_watchdog.py`, `core/agent/acp_events.py` |
| Budget qui avertit puis met en pause ou finalise | `skills/library/token_budget.py` |
| Preuve exigée, vérifiée par un contrôle de texte | `core/board-service/verifier.py`, `shared_lessons.py` |
| Pas de sous-agents natifs dans un worker | `core/agent/README.md`, `core/agent/claude/skill_guard.py` |
| Versions de harnais vérifiées | `VERIFIED_VERSIONS` dans `core/agent/harness_config.py`, `check_harness.py` |
| Contexte partagé | `core/board-service/`, `core/agent/mcp/board.cjs` |
| Message livré pendant le tour, via un wrapper MCP | `core/agent/mcp/notice_shim.cjs` |

## À ne pas reprendre

- L'absence d'orchestrateur : elle contredit le graphe déterministe qui fait notre produit, et leurs gains se mesurent sur des heures avec des dizaines d'agents.
- La pile Gitea, Mattermost, MySQL, proxy et Docker : trop lourde pour une app Mac. Chez nous, l'isolation passe par les worktrees.
- Le vérificateur qui arrête un agent dont la revendication recoupe celle d'un autre (`adaptive_n_agent.py`) : il n'a de sens que si les agents choisissent eux-mêmes leur travail. Chez nous, c'est le script qui le distribue.
- Les relances d'agents inactifs, les rappels d'échéance et les demandes de publication sur le tableau : ils servent des agents qui vivent des heures. Les nôtres s'arrêtent quand leur tâche est finie.
