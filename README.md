# workflow-runtime

Runtime local et ouvert pour les dynamic workflows : des scripts JavaScript qui orchestrent de nombreux agents (fan-out, pipelines, boucles, vérification croisée), sur le modèle des workflows de Claude Code, mais exécutables sur plusieurs harnais (Claude Code, Codex, OpenCode).

Statut : cadrage. Pas encore de code. Langage : TypeScript.

## Documents

- `docs/vision.md` : le projet dans son ensemble et le périmètre du runtime
- `docs/decisions.md` : ce qui est décidé
- `docs/open-questions.md` : ce qui reste ouvert, avec les propositions déjà discutées
- `docs/claude-code-compat.md` : le format Claude Code de référence (API, limites, reprise, budget)
- `docs/harnesses.md` : les trois harnais de la V1 et ce qu'il faut vérifier sur chacun

L'interface graphique est un autre repo : `workflow-app`.
