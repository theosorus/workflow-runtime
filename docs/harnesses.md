# Harnais de la V1

Trois harnais seulement : Claude Code, Codex, OpenCode (D4). Chacun sera branché par un adaptateur (contrat : `open-questions.md`, Q4).

## SDK candidats

Vérifié sur npm le 2026-12-15 :

| Harnais | Paquet | Version | Dépôt |
| --- | --- | --- | --- |
| Claude Code | `@anthropic-ai/claude-agent-sdk` | 0.3.347 | github.com/anthropics/claude-agent-sdk-typescript |
| Codex | `@openai/codex-sdk` | 0.177.4 | github.com/openai/codex |
| OpenCode | `@opencode-ai/sdk` | 1.19.6 | non indiqué dans les métadonnées npm |

Autre voie pour chacun : piloter le CLI en mode non interactif. C'est le choix de `@fish59fish/dynamic-workflows` (`claude -p --output-format stream-json`, `codex exec --json`, un processus par agent, usage connu seulement à la fin). Sa propre doc cite le Claude Agent SDK et le Codex App Server comme surfaces plus riches (événements en streaming, reprise de session) ; le Codex App Server reste à vérifier de notre côté. Le budget strict (D7) et le flux d'activité en direct poussent vers les SDK.

## À vérifier pour chaque harnais

Ces points décident de ce que l'adaptateur doit compenser :

- sortie structurée native (sinon le runtime valide et relance) ;
- choix du modèle, et liste des modèles disponibles ;
- endpoint personnalisé et modèles locaux ;
- modèle de permissions (outils autorisés, modes de sandbox, approbations) et ce qui ne se traduit pas ;
- serveurs MCP ;
- skills ;
- usage en tokens : remonté en streaming, ou seulement à la fin ;
- arrêt propre d'un agent en cours ;
- répertoire de travail et worktrees ;
- authentification : clé API ou session du CLI.

## Hors V1

Aucun autre harnais pour l'instant. Pour mémoire, `@fish59fish/dynamic-workflows` gère aussi Pi.
