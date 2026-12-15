# Q3 : identité des appels dans le journal

Recherche du 2026-12-15. Ce dossier contient des expériences, pas du code du runtime.

## La question

Le journal garde le résultat de chaque agent d'un run. À la reprise (ou après la modification d'un agent), le runtime doit décider, pour chaque appel, s'il peut réutiliser le résultat enregistré ou s'il doit relancer l'agent. Il faut donc :

1. reconnaître qu'un appel est "le même" qu'un appel du run précédent (l'identité) ;
2. savoir quand un résultat enregistré n'est plus valable, même si l'appel n'a pas changé (l'invalidation).

## Hypothèse de départ

Si l'identité d'un appel est son rang de lancement ("le n-ième appel du run"), une reprise à l'identique refait des agents pour rien dès qu'un `pipeline()` a plusieurs étapes : l'étape 2 d'un item part quand son étape 1 se termine, donc l'ordre des étapes 2 dépend des temps de réponse, et il change à la reprise.

## Ce qui a été mesuré

### 1. fish (`@fish59fish/dynamic-workflows` 0.1.0), vrai moteur, faux harnais

`fish-resume-test.mjs` : on lance un workflow avec un faux harnais aux temps de réponse aléatoires, puis on le reprend à l'identique (même script, journal complet) avec d'autres temps de réponse. 20 essais par forme.

| Forme | Agents | Relancés à la reprise (moyenne) |
| --- | --- | --- |
| parallel, 1 étape | 6 | 0 |
| pipeline, 2 étapes | 12 | 5,8 |
| pipeline, 3 étapes | 18 | 11,8 |

Hypothèse confirmée pour fish : sa clé est le rang de lancement.

Pour rejouer : `npm pack @fish59fish/dynamic-workflows@0.1.0`, extraire, installer `acorn`, `typebox` et `yaml` avec `--ignore-scripts`, puis `node fish-resume-test.mjs <dossier du paquet>`.

### 2. Claude Code 2.1.347, vrai run

`cc-probe.workflow.js` : pipeline de 2 étapes sur 2 items (`slow`, `fast`), agents Haiku. Dans le run d'origine, l'étape 1 de `slow` a fini en dernier, donc l'étape 2 de `fast` a été lancée avant celle de `slow` (voir `cc-probe-journal.jsonl`, journal réduit). Reprise à l'identique : "4 of the journal's 4 saved results served from cache", 0 token.

Hypothèse réfutée pour le Claude Code actuel. `keys.mjs` recalcule les clés du journal : la clé de l'étape 2 d'un item est chaînée sur la clé de l'étape 1 **du même item**, pas sur l'appel lancé juste avant. Claude Code chaîne donc le hash le long de la lignée de chaque item (sa branche), ce qui rend la reprise indépendante des temps de réponse. Le préfixe de départ des étapes 1 n'a pas pu être reconstitué de l'extérieur.

`internals.md` (reverse engineering de la version 2.1.187) décrivait un chaînage dans l'ordre global de lancement, comme fish. Claude Code est donc passé de l'ordre global à la lignée entre 2.1.187 et 2.1.347 : il a rencontré ce problème et l'a corrigé.

Témoin : une première sonde dont l'ordre d'origine était déjà le bon a aussi été reprise à 100 % depuis le cache.

### 3. Simulation des règles (`journal-sim.mjs`)

Mini runtime sans dépendance, faux harnais, 30 minutages par cas. Trois règles comparées :

- **ordre global** : clé chaînée dans l'ordre de lancement, le premier écart relance tout ce qui suit (fish, Claude Code 2.1.187).
- **lignée** : clé chaînée le long de la branche, le premier écart relance tout ce qui suit. Modèle du Claude Code actuel ; la clé est mesurée, la règle d'invalidation est déduite de la description du tool ("that call and every later one run again").
- **proposition** : voir plus bas.

Un même oracle juge les trois règles. Un résultat réutilisé est **exposé** si un agent capable d'écrire avait démarré avant lui dans le run d'origine et n'a pas lui-même été réutilisé à l'identique (modifié, relancé ou retiré) : le résultat a pu lire des fichiers qui ne sont plus les mêmes. Il l'est aussi si un écrivain inséré avant lui a été lancé avant qu'il soit servi.

Relances moyennes, et réutilisations exposées cumulées sur les 30 essais :

| Cas | Agents | Ordre global | Lignée | Proposition |
| --- | --- | --- | --- | --- |
| Reprise à l'identique, pipeline 3 étapes | 18 | 11,8 / 0 | 0 / 0 | 0 / 0 |
| Reprise à l'identique, concurrence écrite à la main | 12 | 5,8 / 0 | 5,8 / 0 | 0 / 0 |
| Lecteur modifié, pipeline 2 étapes | 12 | 10 / 0 | 10 / 0 | 4,4 / 0 |
| Lecteur modifié, pipeline 3 étapes | 18 | 16 / 0 | 16 / 0 | 9,6 / 0 |
| Lecteur modifié, concurrence écrite à la main | 12 | 10 / 0 | 10 / 0 | 10 / 0 |
| Écrivain modifié, pipeline 2 étapes | 12 | 5,8 / 0 | 4 / **49** | 3,4 / 0 |
| Écrivain modifié, pipeline 3 étapes | 18 | 11,8 / 0 | 10 / **49** | 8,5 / 0 |
| Écrivain modifié, concurrence écrite à la main | 12 | 5,8 / 0 | 5,8 / 0 | 8 / 0 |
| Lecteur ajouté | 5 | 4 / 0 | 4 / 0 | 1 / 0 |
| Écrivain ajouté | 5 | 4 / 0 | 4 / 0 | 4 / 0 |
| Écrivain retiré | 5 | 3 / 0 | 3 / 0 | 3 / 0 |

Lecture :

- La proposition ne relance rien sur une reprise à l'identique, quelle que soit la forme, et n'expose aucun résultat.
- La lignée règle le minutage des pipelines (comme mesuré sur Claude Code) mais, avec la règle "tout ce qui suit dans l'ordre de la reprise", elle réutilise des résultats qui ont démarré après l'écrivain modifié dans le run d'origine : ce qui est "après" dépend de l'ordre de la reprise, pas de l'ordre réel.
- Dans une portée à concurrence écrite à la main, la proposition retombe sur une règle prudente et relance parfois plus que les autres. Le linter doit pousser vers `parallel()` et `pipeline()`.

`node journal-sim.mjs` pour tout rejouer.

Une première version de la proposition servait les résultats dès qu'ils étaient demandés, et son oracle jugeait dans l'ordre de la reprise. Elle semblait relancer moins (2 au lieu de 4,4 pour un lecteur modifié), mais elle réutilisait des résultats exposés. C'est ce défaut qui a conduit à servir le cache dans l'ordre d'origine.

## Pourquoi Claude Code relance "tout ce qui suit"

C'est la bonne raison que l'on cherchait. Un agent n'est pas une fonction pure : il modifie des fichiers, lance des commandes, touche à git. Le journal ne voit pas ces effets. Si un agent modifié est relancé, il peut écrire autre chose, et tout agent qui a démarré après lui a pu lire ce qu'il avait écrit. Sans savoir qui lit quoi, la seule règle sûre est de relancer tout ce qui suit. Claude Code ne sait pas si un agent de workflow peut écrire (ils tournent tous en `acceptEdits`), donc cette prudence est justifiée chez lui. Mais "après" doit se lire dans la chronologie du run d'origine, sinon la règle laisse passer des cas.

## La proposition

1. **Identité structurelle.** Un appel est identifié par sa place dans la structure du script (portée : item de pipeline et étape, branche de `parallel`, sous-workflow), par le hash de son contenu (prompt, harnais, modèle, schema, effort, isolation, agentType, permissions effectives, version du protocole de l'adaptateur) et par son numéro d'occurrence parmi les appels identiques de la même portée. Même principe que la lignée de Claude Code, et robuste en plus à la concurrence écrite à la main. Le journal garde aussi le chemin lisible (`pipeline 0, item 2, étape 1`) : c'est l'identité d'un nœud dans le graphe de l'app.
2. **Le cache est rendu dans l'ordre d'origine.** Le journal enregistre l'ordre de démarrage de chaque appel. À la reprise, un résultat en cache n'est rendu que quand tout ce qui avait démarré avant lui dans le run d'origine est tranché (réutilisé, relancé, ou constaté absent). Si plus rien ne peut avancer, l'appel tranché le plus ancien est déclaré retiré du script.
3. **Barrière.** Un agent capable d'écrire qui doit tourner (modifié, nouveau, inachevé, ou retiré) pose une barrière à sa position d'origine : tout ce qui avait démarré après lui est relancé.
4. **Les lecteurs ne posent pas de barrière.** Si la couche de permissions (D6) garantit qu'un agent ne peut rien écrire, sa relance ne touche pas au reste : seuls les appels dont le contenu change (ceux qui reçoivent son nouveau résultat) sont relancés. Un agent dont on ignore s'il écrit (Bash, MCP inconnu) est traité comme écrivain : sans information de permissions, la règle reste sûre, elle économise juste moins.
5. **Position d'un appel modifié ou inséré.** Elle se lit dans la portée : ce qui se trouvait à la même place dans le run d'origine. Dans une portée où l'ordre dépend des temps de réponse (concurrence écrite à la main), on ne s'y fie pas et on pose la barrière au plus tôt.

Piste à vérifier : un écrivain isolé dans son propre worktree (`isolation: 'worktree'`) n'écrit pas dans l'espace des autres. Il pourrait ne pas poser de barrière, ce qui compte beaucoup pour les migrations en parallèle. Non simulé.

## Limites et vérifications restantes

- La règle d'invalidation du Claude Code actuel n'est pas mesurée (seule l'identité l'est). Un test : modifier l'étape 1 d'un item et voir si l'autre item est relancé.
- Le comportement de Claude Code avec de la concurrence écrite à la main (`Promise.all` sans `parallel`) n'est pas mesuré.
- La simulation modélise les effets de bord par l'ordre de démarrage, comme Claude Code. Les effets externes (réseau, bases, services) relèvent de la même règle seulement si l'outil qui les produit est classé écrivain.
- Les fichiers modifiés par un run ne sont pas remis en état à la reprise, ni chez Claude Code ni ici. C'est hors du journal.
