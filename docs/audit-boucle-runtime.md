# Audit de la boucle d’amélioration

Essais du 16 décembre 2026 sur des révisions figées du runtime. La surveillance a été exercée sur une copie de travail dédiée. Les rapports et les journaux des essais se trouvent dans `.dw/improvement`.

## Exécutions observées

| Parcours | Observation |
| --- | --- |
| Surveillance en simulation | Deux cycles sur `1344381` et `0b35cee`, avec transmission de la révision précédente au second cycle. Aucun nouveau run pendant les sondages où HEAD restait identique. Deux résultats réutilisés et zéro jeton à chaque reprise. |
| Studio en réel avec `opencode/big-pickle` | Le run `wf_3511e0b3014a` a atteint son délai à 240 s. Un agent avait déjà conservé un constat exploitable. OpenCode a communiqué 8 510 jetons de sortie et 0 USD pour ce run. |
| Sortie structurée et liste d’outils vide | Deux audits OpenCode sont restés sans sortie observée jusqu’au délai. Un essai comparatif de 30 s avec `opencode/deepseek-v4.1-flash-free` a terminé l’appel avec le droit `read` et interrompu celui à liste vide. L’essai ne suffit pas à attribuer le blocage au modèle ou au serveur. |
| Revue large avec le droit `read` | `wf_ea7436c219d4` a dépassé le seuil d’admission de 8 000 jetons. Le bilan indique 24 598 jetons de sortie et 0 USD, puis un arrêt au délai de 120 s. |
| Revue ciblée avec OpenCode | `wf_c77f4b9b4907` a examiné uniquement `src/cli/studio/index.ts:112–151`, dans le dossier d’extraits. Le run a atteint son délai de 65 s après 787 jetons de sortie, avec 0 USD communiqué. |
| Arrêt sur budget avec Claude Code | `wf_cace50f64f12` a déclenché l’arrêt des deux agents à 2 516 jetons observés pour un seuil de 2 500. Le bilan final a conservé 2 529 jetons et l’état `aborted`. |
| Revue ciblée et reprise avec Claude Code | Les deux agents de `wf_df22aef764be` ont terminé en 22,4 s. Le bilan indique 5 426 jetons de sortie et environ 0,00514 USD. La reprise a rendu le même rapport avec deux résultats en cache, zéro jeton et un nouvel identifiant d’exécution. Elle a gardé le même identifiant de run. Une seconde demande du même cycle a rendu le rapport enregistré. |

Le droit `read` est conservé dans la recette avec extraits. Le superviseur affiche les agents actifs et le temps écoulé depuis le dernier événement. Il demande l’arrêt dès le franchissement observé du seuil et relit les résultats d’agents enregistrés après une interruption. Un événement d’usage peut représenter plusieurs jetons déjà générés. L’arrêt superviseur intervient à la réception de cet événement.

## Défauts confirmés et corrections

- **Molette de l’historique en terminal étroit.** Le premier audit OpenCode a localisé la décision à la colonne dans l’ancien contrôleur. À 54 × 24, le détail affichait encore `1–7/35` après un cran vers le bas. Le correctif `cfef815` utilise les limites du volet tel qu’il est dessiné. Le même essai passe à `4–10/35`. [Rendu du Studio](../src/cli/studio/view.ts) · [Tests de géométrie](../tests/studio-view.test.ts)
- **Agent absent après une interruption.** Un test arrête un run pendant sa décision de journal. L’appel apparaît dans le résultat terminal du runtime et était absent du Studio. Le correctif `0b35cee` réconcilie les agents affichés avec ce résultat et distingue un appel inachevé d’un agent encore actif. [Projection du résultat](../src/cli/studio/run.ts) · [Test de l’interruption](../tests/studio-run.test.ts)
- **Constats et statut perdus par le superviseur.** Sur l’ancien cycle, le rapport global indiquait zéro constat bien qu’un résultat d’agent soit durable. Le superviseur relit le journal via `dw inspect --results`. Une seconde demande sur la même révision restitue maintenant le statut et le chemin du rapport existant. Un test de bout en bout couvre aussi la transmission d’un constat conservé, la génération et le contrôle d’un diff sur la révision suivante, puis l’arrêt au seuil observé. [Tests du cycle](../tests/runtime-improvement.test.ts)

Les propositions restent des diffs à relire. La vérification d’application Git confirme que l’extrait correspond à la révision auditée. Les deux correctifs Studio ont passé leurs reproductions et leurs tests ciblés avant commit.

La vérification de `4ac6c60` passe TypeScript, la compilation et 431 tests sur Node 22.24 et 26.6. Un cycle réel sur le même commit a reproduit un échec intermittent du test d’arrêt gracieux de Claude Code. Le bilan a conservé le code d’échec du test et poursuivi l’audit. Le cycle ciblé suivant a validé les 431 tests. Ce test est également modifié dans le chantier parallèle sur les harnais, où deux relances ciblées ont réussi.

[Lancer et surveiller la boucle](amelioration-continue.md)
