# Questions ouvertes

Rien ici n'est décidé. Les "propositions" viennent des discussions de cadrage ; elles servent de point de départ, pas de règle. Une question tranchée part dans `decisions.md`.

## À trancher avant d'écrire du code

### Q1. Plateforme et distribution du runtime

Tranchée : D16.

### Q2. Partir de l'existant ou non

Tranchée : D14.

### Q3. Format du journal et clé de cache

Principe tranché : D15. Reste ouvert : le format exact du fichier de journal, la mesure de la règle d'invalidation du Claude Code actuel, et son comportement avec de la concurrence écrite à la main (voir `research/q3-journal/README.md`, "Limites").

### Q4. Contrat avec les harnais (Executor)

Proposition :

- entrée : prompt, modèle, outils autorisés, répertoire de travail ou worktree, schema, skills, serveurs MCP, budget ;
- sortie : flux d'événements normalisé, résultat final, usage, statut ;
- une déclaration de capacités : sortie structurée, MCP, skills, granularité des permissions, usage en streaming ou non.

Le runtime vérifie les capacités avant de lancer le run : un script qui demande des skills sur un harnais qui ne les gère pas échoue au chargement, pas au 40e agent. Quand un harnais ne gère pas le schema nativement, le runtime valide et relance. Écrire deux adaptateurs (par exemple Claude Code et Codex) avant de figer l'interface, pour voir ce qui fuit.

### Q5. Protocole d'événements

Consommé par l'app, par le budget, et plus tard par la comparaison et les juges. Proposition : regarder les conventions sémantiques OpenTelemetry pour la GenAI avant d'inventer un schéma, pour que les traces puissent s'afficher dans des outils existants (Langfuse, Phoenix). À vérifier.

### Q6. Sandbox des scripts

Tranchée : D17.

## Format et compatibilité

### Q7. Extensions du format

Tranchée provisoirement : D19 (clé `dw`). `meta.spec` pour versionner le format reste à décider.

### Q8. Version de référence de Claude Code et suite de conformité

Le format bouge d'une version à l'autre (mot-clé de déclenchement, chemins, limites, sémantique de reprise). Proposition : figer une version de référence et écrire tôt une suite de conformité : replay, `null` dans `pipeline()` et `parallel()`, retries du schema, `Date.now()` qui lève, plafond de 4 096 items, plafond de 1 000 agents. C'est aussi cette suite qui rendrait une future spec réelle.

### Q9. Limites de Claude Code : reproduire ou lever ?

- Reprise limitée à la session : on peut persister les runs sur disque.
- Pas d'input utilisateur en cours de run : ajouter des points de validation humaine ?
- Concurrence : configurable, avec quelle valeur par défaut ?
- 1 000 agents par run, 4 096 items par appel.

### Q10. Seuils des directives de taille

Les notes du projet disent `medium` = moins de 10 agents ; la doc Claude Code dit moins de 15. Lequel garder ? Et la directive reste-t-elle un conseil au builder (comme dans Claude Code) ou devient-elle aussi un plafond appliqué par le runtime ?

## Budget

### Q11. Unité

Tokens de sortie (comme Claude Code), tokens totaux, ou coût en dollars ? Les harnais ne remontent pas l'usage de la même façon.

### Q12. Granularité et dépassement

Run seulement, ou run, phase et agent ? Au dépassement : refuser de lancer l'agent suivant (ce que fait Claude Code), ou tuer l'agent en cours (exige l'usage en streaming) ? Quelle marge de sécurité, sachant qu'un agent peut dépasser avant qu'on le voie ?

## Édition graphe et script (concerne aussi l'app)

### Q13. Rendre le script éditable par une UI

Un script JS arbitraire ne se traduit pas en graphe statique (boucles qui dépendent d'un résultat, fan-out de taille inconnue, conditions). D10 impose que le script reste la source de vérité.

Proposition : une forme canonique. Les agents sont déclarés en tête de script comme des specs littérales nommées (prompt, modèle, harnais, outils, schema, skills) ; le corps ne fait que l'orchestration.

- L'inspecteur ne modifie que ces littéraux : le round-trip AST reste simple (recast conserve le formatage).
- Le graphe vient de l'analyse statique pour la structure connue, enrichie par la trace d'exécution en live (nombre réel d'agents, chemins pris).
- La logique de contrôle s'édite dans le code, pas en glisser-déposer.
- Le skill du builder impose la forme canonique.
- Un linter signale qu'un script importé hors forme canonique est seulement visualisable.

### Q14. Où vivent l'analyse statique et le linter

Proposition : dans le runtime, pour que tous les clients en profitent.

### Q15. Relancer depuis un nœud

D15 le rend possible : chaque appel du journal porte le chemin de son nœud. On modifie un agent, on relance ; ce qui n'en dépend pas vient du cache. Reste à définir ce que l'app montre avant la relance (quels nœuds seront relancés).

## Harnais et configuration

### Q16. Endpoints personnalisés et modèles locaux

Proposition : ne pas écrire notre propre harnais ; passer par les harnais qui acceptent une URL de base (Claude Code via `ANTHROPIC_BASE_URL` derrière une gateway, providers de Codex et d'OpenCode). À vérifier pour chacun.

### Q17. Authentification

Clés API, ou session déjà connectée des CLI installés ? Pour un usage perso, le CLI installé est le plus simple. Pour un produit distribué, l'usage normal passe par des clés API. À vérifier selon les conditions de chaque fournisseur.

### Q18. Terminal d'un agent

En mode SDK il n'y a pas de TTY. Proposition : un flux d'événements structuré (appels d'outils, sorties, usage), plus lisible qu'un terminal ; un vrai pty seulement en option.

### Q19. Isolation par worktree

Centrale ou secondaire ? Dépend de Q21.

## Produit

### Q20. Outil perso ou produit distribué ?

Change la question des clés, de la sécurité du sandbox, de l'effort sur l'UX et de la licence.

### Q21. Surtout du code, ou aussi des tâches génériques ?

Code (worktrees, migrations) ou aussi recherche, documents ? Détermine si l'isolation git est centrale.

### Q22. Où vit le builder ?

Proposition : dans le runtime (par exemple `dw new "..."`), pour qu'il marche sans l'app. Point de départ de son skill : le matériel de `../workflow-skill/`.

### Q23. Langue des repos

Français aujourd'hui. Anglais si le projet est ouvert publiquement ?

### Q24. Préparer la comparaison et les juges

Reportés (R2), mais c'est sans doute ce qui distinguera le projet de `/workflows` dans Claude Code. Le format du journal et des événements devrait permettre de comparer deux runs sans refonte.
