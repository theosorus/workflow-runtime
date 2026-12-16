# Amélioration continue du runtime

Le workflow `runtime-improvement` utilise le runtime pour examiner le runtime. Deux agents relisent indépendamment un périmètre du code. S’ils trouvent une piste et qu’il reste du budget, un troisième vérifie les preuves et propose au plus une correction locale.

## Lancer un cycle

Depuis le dépôt, la simulation vérifie l’orchestration et la reprise.

```sh
npm run improve:runtime -- --focus studio --replay
```

L’audit réel du même périmètre avec OpenCode demande un modèle explicite.

```sh
npm run improve:runtime -- --focus studio \
  --executor opencode --model opencode/big-pickle --budget 8000 --replay
```

Les périmètres sont `studio`, `journal`, `harnais` et `boucle`. `--file src/cli/studio/index.ts --line 130` cible une fenêtre autour d’une ligne. `--timeout-ms` borne le run. Utilise `--output` pour choisir le dossier des rapports ou `--rerun` pour relancer ponctuellement une révision déjà traitée.

Le superviseur demande l’arrêt des agents actifs dès que le flux d’événements indique que le seuil de jetons de sortie est atteint. Le harnais peut signaler les jetons par lots ou continuer brièvement pendant l’arrêt. Le rapport garde l’usage final et le point où l’arrêt a été demandé.

## Suivre les révisions

```sh
npm run improve:runtime -- --focus studio \
  --executor opencode --model opencode/big-pickle --watch --interval-ms 60000
```

Le superviseur attend un nouveau commit et audite chaque révision qu’il observe au plus une fois pour un même dossier de résultats, périmètre, harnais, modèle, budget et délai. Il transmet les constats ancrés du dernier ancêtre audité. Ctrl+C lance l’arrêt du cycle. `--cycles 2` arrête la surveillance après deux nouveaux audits.

Chaque cycle installe le verrou npm dans une copie de Git, exécute TypeScript, les tests et la compilation, puis lance le CLI compilé de cette révision. Les modifications locales en cours restent dans le checkout de travail. Si la compilation échoue, le cycle garde ses diagnostics et s’arrête avant le lancement du workflow.

## Relire et appliquer une correction

Sous `.dw/improvement`, chaque cycle contient `report.json`, ses contrôles, l’entrée exacte, les événements NDJSON et les journaux de reprise. La sortie standard contient le chemin du rapport. Les messages de suivi s’affichent sur stderr.

- Un constat **ancré** pointe vers un fichier suivi du périmètre et une ligne existante. Un contrôle ciblé reste nécessaire pour confirmer le comportement.
- Un **diff préparé** remplace un extrait unique. Le superviseur vérifie son application avec `git apply --check` sur la copie de la révision. La relecture du diff et l’exécution des tests avec la correction font partie de sa validation avant application au dépôt.
- Avec `--replay`, le superviseur compare le résultat, les identifiants, le cache et l’usage de deux exécutions. Si le premier run échoue, le superviseur récupère les observations déjà journalisées et termine le cycle.

```sh
node dist/cli.js inspect <runId> --journal-dir <dossier-du-cycle>/runs --results
```

Le superviseur fournit un jeu borné d’extraits de la révision. Il privilégie les fichiers modifiés du périmètre, puis les fichiers signalés lors du cycle précédent. Le dossier de travail des agents contient ces extraits aux chemins et numéros de ligne d’origine. Le journal affiche les extraits transmis et l’activité observée pendant les attentes. Le rapport vérifie également l’intégrité de la copie et des extraits après le run et la reprise. Les rapports et journaux peuvent contenir des extraits du code.

[Résultats du pilote et corrections vérifiées](audit-boucle-runtime.md)
