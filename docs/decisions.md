# Décisions

Ce qui est décidé. Une décision ne change que par une nouvelle entrée datée qui la remplace. Les propositions encore en discussion sont dans `open-questions.md`.

## D1. Le runtime est le nôtre

2026-12-15. Le runtime exécute lui-même les scripts et lance les harnais. Il ne pilote pas le runtime de Claude Code.

Raison : piloter Claude Code en ferait l'exécuteur de chaque agent. On perdrait le choix du harnais par agent, le budget strict et l'observation du run de l'intérieur.

## D2. Compatible avec le format Claude Code, au moins au début

2026-12-15. Un script de workflow Claude Code tourne sans modification. Une spec propre au projet viendra peut-être ensuite.

Raison : le but est de reprendre l'idée des workflows de Claude Code et de l'ouvrir. Référence : `claude-code-compat.md`.

## D3. Deux repos : runtime et app

2026-12-15. `workflow-runtime` (le gros du projet, construit en premier) et `workflow-app` (l'app Mac, construite ensuite).

Raison : l'app est un client parmi d'autres. Un runtime enfermé dans l'app serait inutilisable sans elle, ce qui contredit l'idée d'ouvrir.

## D4. Trois harnais en V1

2026-12-15. Claude Code, Codex, OpenCode. Rien d'autre pour commencer.

## D5. Harnais et modèles autorisés configurables

2026-12-15. L'utilisateur choisit quels harnais sont disponibles et, pour chacun, quels modèles. Ni le builder ni un run ne peuvent en sortir.

## D6. Permissions : une couche abstraite, des trous visibles

2026-12-15. Les permissions et la comptabilité des tokens ne s'expriment pas pareil d'un harnais à l'autre (par exemple `allowedTools` côté Claude, modes de sandbox côté Codex). La gestion fine des permissions est une couche abstraite traduite vers chaque harnais. Ce qu'un harnais ne sait pas appliquer est signalé, jusque dans l'UI.

## D7. Budget fin

2026-12-15. Au minimum un plafond total par workflow. Unité et granularité plus fine : `open-questions.md`, Q11 et Q12.

## D8. Directives de taille

2026-12-15. Quatre valeurs : `unrestricted` (pas de consigne), `small`, `medium`, `large`. Seuils exacts à confirmer : `open-questions.md`, Q10.

## D9. Le builder

2026-12-15. La création assistée par IA passe par un agent dédié, doté d'un skill qui lui donne un savoir-faire complet sur l'écriture de workflows. L'utilisateur choisit son modèle. Le besoin se précise dès le départ par des cases à cocher, dont une option "pose-moi des questions pour clarifier le besoin".

## D10. Le script JS est la source de vérité

2026-12-15. Derrière chaque workflow il y a le script JS qui le pilote. Une modification faite dans l'interface modifie le script.

## D11. Déterminisme

2026-12-15. Découle de D2. Dans un script, `Date.now()`, `Math.random()` et `new Date()` sans argument lèvent une erreur. Le temps passe par `args`. Un run relancé refait les mêmes appels.

## D12. Local, avec une app Mac

2026-12-15. Tout tourne en local. Le client principal est une app Mac.

## D13. TypeScript

2026-12-15. Le runtime est écrit en TypeScript. Plateforme d'exécution et forme de distribution : `open-questions.md`, Q1.

## D14. On repart de zéro

2026-12-15. Le runtime est écrit de zéro, sans partir de `@fish59fish/dynamic-workflows`. Ses bonnes idées sont notées dans `idees-a-reprendre.md`.

Raison : cœur centré sur Pi, liste de harnais fermée, adaptateurs CLI lancés une fois, budgets souples, écarts avec le format Claude Code, dépôt introuvable. Analyse : `prior-art/fish-dynamic-workflows.md`.

## D15. Identité des appels et invalidation du journal

2026-12-15. Un appel est identifié par sa place dans la structure du script (portée), le hash de son contenu et son numéro d'occurrence dans la portée, jamais par son rang de lancement. Le journal enregistre aussi l'ordre de démarrage d'origine et le chemin lisible de chaque appel. À la reprise, le cache est rendu dans l'ordre de démarrage d'origine. Un agent capable d'écrire qui doit tourner (modifié, nouveau, inachevé, retiré) invalide tout ce qui avait démarré après lui dans le run d'origine ; un agent garanti en lecture seule par la couche de permissions n'invalide que les appels dont le contenu change.

Raison : un rang de lancement dépend des temps de réponse (mesuré sur fish : une reprise à l'identique relance presque tout après la première étape d'un pipeline). Claude Code est passé lui-même à une identité par lignée (mesuré sur la version 2.1.347). La règle "tout ce qui suit est relancé" vient des effets de bord des agents ; elle n'est sûre que lue dans la chronologie d'origine (simulation : la lignée avec l'ordre de la reprise réutilise des résultats exposés quand un écrivain change). Détail, mesures et limites : `research/q3-journal/README.md`.

## D16. Plateforme et distribution

2026-12-15. Node 22 ou plus, TypeScript strict en modules ES. Le runtime est un paquet npm (`workflow-runtime`, nom provisoire, non publié) avec un CLI `dw`. Le serveur local viendra après le noyau. Outillage de départ : `tsc` et `vitest`.

Raison : les scripts sont du JavaScript exécuté en sandbox, et Claude Code comme OpenCode ont un SDK TypeScript.

## D17. Sandbox des scripts : node:vm

2026-12-15. Les scripts tournent dans `node:vm`, qui assure le déterminisme (D11) mais n'est pas une frontière de sécurité. Les scripts sont considérés comme du code de confiance. `isolated-vm` ou un sandbox système seront étudiés si des scripts non fiables doivent tourner.

## D18. Harnais prioritaires : Claude Code et OpenCode

2026-12-15. Les deux premiers adaptateurs sont Claude Code (format de référence) et OpenCode ; Codex vient ensuite. Les adaptateurs passent par les SDK plutôt que par un CLI lancé une fois, pour avoir les événements et l'usage en streaming (budget strict, flux d'activité).

Raison : OpenCode donne accès à des tokens peu chers, idéal pour faire tourner de vrais workflows pendant le développement.

## D19. Extensions du format sous `dw` (provisoire)

2026-12-15. Les options propres au runtime vivent sous une seule clé de `agent()` : `agent(prompt, { ..., dw: { executor, permissions } })`. Les options de Claude Code gardent leur sens. Provisoire : à revoir avec la future spec (R3).

## D20. Builder conversationnel dans le CLI

2026-12-16. `dw builder` reçoit la discussion et le script courant à chaque tour. Le runtime confie la rédaction à un agent dédié, vérifie les propositions avec son analyseur et renvoie le message et le script au client. Le client garde la discussion et décide quand appliquer une proposition.

Raison : une seule clé limite le risque de collision avec une future option de Claude Code (Q7).

## D21. `dw.harness`, contrôle au chargement et corrections du Builder

2026-12-17. Cette décision affine D19 et D20.

- `dw.executor` reste le nom canonique. `dw.harness` est accepté comme alias et `dw.executor` prévaut si les deux sont présents. L’identifiant `claude` désigne `claude-code`. Le journal et le graphe ne voient que la forme canonique.
- Les options `dw` littérales sont vérifiées au chargement du script (`check`, `graph`, `run`, Builder), avec la ligne et une suggestion. Les valeurs calculées restent vérifiées à l’appel. Les identifiants de harnais ne sont vérifiés que si l’appelant fournit la liste des harnais connus, ce que fait le CLI.
- Les événements d’un appel indiquent le nœud du graphe statique dont il vient (`call.node`).
- Le Builder respecte les harnais nommés par l’utilisateur, agent par agent, et fait corriger lui-même un script refusé, deux fois au maximum. Sans `--model`, il utilise le modèle par défaut du harnais.
- Le journal garde la cause de l’échec d’un run.
- À la reprise, la politique de modèles compte appel par appel. Autoriser un harnais de plus ou confier un agent à un autre harnais ne relance que les appels concernés.

- OpenCode : pendant un run, personne ne peut répondre à une demande d’approbation. Une règle `ask` de l’agent devient donc `deny`. Une demande rejetée terminait le tour sans réponse, alors qu’un refus par règle est une erreur que l’agent lit et contourne. Les outils perdus de cette façon sont signalés (`APPROVAL_DENIED`).
- Une connexion perdue avec le fournisseur a le code `PROVIDER`, pas `AGENT_ERROR`.
- Dans le graphe, un `label` calculé garde son texte et nomme ses variables, par exemple `Auditer {fichier}`.
- `allowedHarnesses` dans la requête du Builder : les harnais choisis dans l’interface sont une règle, pas une phrase du texte. Le runtime la donne au Builder puis la vérifie sur chaque `agent()` du script proposé : harnais absent, calculé ou exclu (`HARNESS_NOT_ALLOWED`). Les corrections automatiques s’appliquent. Un script qui garde un harnais exclu n’est jamais transmis, car au lancement le script suffit à autoriser ses harnais (A14 de l’app).
- Worktree et dossier sans Git : l’aperçu du Builder dit si le dossier est un dépôt Git et nomme les dépôts qu’il contient. Un `isolation: "worktree"` proposé hors d’un dépôt est refusé à la vérification et corrigé. Constaté le 2026-12-18 : un espace de travail qui regroupe deux dépôts a fait échouer l’agent d’implémentation après 2 minutes d’analyse.
- OpenCode : « This model is not available in your subscription tier » a le code `MODEL`, pas `AUTH`. La clé fonctionne, c’est le modèle qui n’est pas inclus chez ce fournisseur (constaté le 2026-12-18 avec `mistral/mistral-5-flash`, alors que `openrouter/mistralai/mistral-5-flash` répondait). Le Builder prend le modèle par défaut du harnais quand un nom de modèle correspond à plusieurs fournisseurs.
- `dw builder --cwd` : le Builder lit le projet avant de proposer. Le runtime joint à chaque tour un aperçu borné (arborescence selon `.gitignore`, instructions, manifestes, état Git, aucun contenu de secret) et donne au Builder `glob` pour explorer la structure. Le Builder conçoit, il ne diagnostique pas : il ne lit pas le code, ce travail revient aux agents du workflow (choix de l’utilisateur, 2026-12-18). Codex ne sait pas restreindre ses outils un par un : chez lui, la règle passe par la consigne et l’écart est signalé. Claude Code dispose alors de 16 tours au lieu de 4. Avant cette correction, le profil du Builder imposait une liste d’outils vide qui annulait celle du tour : avec un dossier, le Builder concevait le workflow à l’aveugle (constaté en réel le 2026-12-18 : aucune lecture, script sans les fichiers ni la commande de test du projet).
- `dw resume --trust-read-only` laisse l’utilisateur traiter un agent en lecture seule comme un lecteur, alors que le harnais ne le garantit pas. La règle D15 reste celle par défaut, et le journal continue d’enregistrer ce qui est garanti.

Raison : un Builder réel a écrit `dw: { harness: "codex" }` pour « que des harnais Codex ». Le mot vient de nos propres docs. Le script passait l’analyse et l’aperçu, puis trois runs ont échoué sans lancer d’agent et sans laisser la cause dans le journal.

## D22. Pas de limite de durée par défaut, relance des agents silencieux

2026-12-18.

- Un run n’a plus de limite de durée par défaut. `--timeout-ms` en fixe une si besoin.
- Un agent dont la tentative ne transmet plus rien pendant `stallMs` repart du même prompt, cinq fois au plus. Le temps passé dans ses propres outils et l’attente d’une limite d’usage ne comptent pas. Après six tentatives silencieuses, l’appel échoue avec `AGENT_STALLED`. C’est le comportement documenté de Claude Code.
- `stallMs` vaut 20 minutes par défaut. `--stall-ms` le change pour tout le run, `agent({ stallMs })` pour un appel. Claude Code ne publie pas sa valeur par défaut ; 20 minutes est le seuil de silence d’Agensh (`skills/library/silence_watchdog.py`).

Raison : un workflow réel d’internationalisation (OpenCode, Mistral) a été arrêté au bout de 30 minutes alors que ses deux agents d’implémentation travaillaient encore. La limite globale coupait un run sain et ne protégeait pas mieux qu’une détection de silence contre un harnais bloqué. Claude Code ne limite pas la durée d’un run.

## D23. Interface française et anglaise, descripteurs de diagnostic additifs

2026-12-18. Le runtime expose `fr` et `en`, avec le français par défaut. Le CLI accepte `--lang` sur toutes les commandes et `DW_LANG`, selon la priorité flag > variable > fr. L’API expose `locale`. Une langue explicite invalide produit `INVALID_LANGUAGE` et le CLI sort avec le code 2. La résolution de `system` reste une responsabilité de l’app.

Les messages destinés à l’utilisateur ont des catalogues typés fr/en à clés et placeholders identiques. Les erreurs, issues, notices, gaps, événements et journaux conservent leur `message` d’origine et ajoutent optionnellement `localizedMessage`, `messageKey`, `params`, `origin` et `locale`. Les codes existants ne changent pas. Le repli suit la langue demandée, le français, puis la clé stable et le texte original explicitement marqué comme non traduit. Les textes fournisseur, script et utilisateur ne sont pas pseudo-traduits.

La langue est une donnée de présentation : elle n’entre dans aucun hash, planKey ou protocolVersion. La copie des erreurs dans la VM garde uniquement les champs canoniques. `DW_LANG` est retiré des environnements copiés pour les harnais sans modifier la variable du processus appelant. Le contrat public et les points d’intégration de l’app sont dans `docs/i18n.md` ; aucun code n’est importé entre les deux dépôts.

Raison : permettre une bascule immédiate côté client sans casser les anciens clients, les scripts, les journaux ni le déterminisme D2/D11/D15.

## D24. Le Builder conçoit selon des principes explicites, mesurés sur un banc d’essai

2026-12-18.

- La compétence du Builder (`src/cli/builder-skill.ts`, en français et en anglais) enseigne la conception, plus seulement le format : quand un workflow est utile et à quelle taille, cinq questions avant d’écrire (éléments, contrat commun, forme, vérification, retour), les formes canoniques avec du code, la consigne complète de chaque agent, la circulation de données compactes sous schema, les écrivains à périmètres disjoints avec un seul propriétaire par fichier partagé, la commande qui réussit comme porte de sortie, les boucles bornées, et une relecture finale du script. Les sources sont dans `docs/prior-art/builder-etat-de-l-art.md`.
- Elle quitte le catalogue de messages : ses exemples de code contiennent des accolades, que l’interpolation du catalogue prendrait pour des paramètres.
- Les directives de taille suivent celles de Claude Code : moins de 5, 15 ou 50 agents au total, fan-out compris.
- `scripts/eval-builder.ts` mesure le Builder sur onze demandes réalistes (`scripts/builder-evals.json`) par `dw builder`. Toute modification de la compétence se mesure avant et après. Avec Mistral 5 Flash sur OpenCode : 31 contrôles sur 36 et 7 cas complets sur 11 avec l’ancien prompt, 36 sur 36 et 11 sur 11 avec celui-ci.

Raison : le run de traduction du 2026-12-18 confiait la moitié d’un chantier d’une centaine de fichiers à chacun de deux agents. Chaque petite modification coûtait un appel au modèle avec 200 000 à 350 000 jetons de contexte, et le run a duré plus d’une heure. Le prompt précédent ne disait rien du découpage, et son exemple faisait passer du texte libre d’un agent à l’autre.

## D25. Traces OpenTelemetry, envoyées par le runtime vers Phoenix

2026-12-20. Quand `DW_TRACES_ENDPOINT` donne l’adresse d’un récepteur OTLP/HTTP (par exemple Phoenix sur `http://127.0.0.1:6006`), `dw run`, `dw resume` et `dw builder` envoient la trace de chaque run et de chaque tour du Builder. Sans la variable, rien ne change. Les simulations ne sont pas tracées.

- Une trace par exécution. La racine est le run (CHAIN : arguments en entrée, résultat en sortie), puis ses phases (CHAIN), puis chaque appel d’agent (AGENT : prompt, réponse, harnais, modèle, usage et coût réel dans `dw.usage.*`). Un tour du Builder est la racine de ses appels. `session.id` vaut l’id du run, partagé par ses reprises, ou `DW_TRACES_SESSION` pour le Builder (l’app y met l’id de la conversation).
- Pour Claude Code, l’adaptateur donne à chaque tentative `TRACEPARENT` et les variables OpenTelemetry de Claude Code (traces en bêta, prompts et détails d’outils inclus, métriques et logs laissés coupés sauf réglage de l’utilisateur). Ses spans `claude_code.interaction`, `llm_request` et `tool` se rangent sous l’agent. Vérifié avec Claude Code 2.1.353 par le SDK et par `claude -p`. Source : https://code.claude.com/docs/en/monitoring-usage, lue le 2026-12-19.
- Pour les harnais qui n’exportent rien (OpenCode, Codex, la capacité `nativeTraces` absente), le runtime ajoute un span LLM par tentative, qui porte les jetons, et un span TOOL par appel d’outil tiré de l’activité. Phoenix ne compte les jetons que sur les spans LLM : chaque jeton est compté une fois.
- Attributs : conventions OpenInference (`openinference.span.kind`, `input.value`, `llm.token_count.*`, `session.id`, `metadata`), lues le 2026-12-19 dans le dépôt Arize-ai/openinference. Langfuse les accepte aussi. Le projet Phoenix vient de l’attribut de ressource `openinference.project.name` : `dynamic-workflow` et `dynamic-workflow-builder`.
- Encodage protobuf écrit à la main (`src/telemetry/otlp.ts`, d’après opentelemetry-proto), sans dépendance : Phoenix refuse le JSON sur HTTP (415), et les spans se déduisent des événements, sans besoin du contexte du SDK OpenTelemetry.
- Les spans d’agent partent à leur fin, par lots d’une seconde. Le run et ses phases partent à la fin du run. Un récepteur absent est signalé une fois sur stderr et ne change jamais le run. La fermeture attend 3 secondes au plus.
- Phoenix calcule son propre coût d’après sa table de prix et ignore `llm.cost.*` (vérifié) : le coût réel du harnais est dans `dw.usage.cost_usd`.

Raison : l’utilisateur veut relire tous ses appels, Builder compris, dans un outil gratuit. Phoenix tourne en local, sans limite d’usage, en un seul processus ; Langfuse auto-hébergé demande sept conteneurs et 16 Go de mémoire conseillés. Les traces restent sur la machine, et l’export standard permet de changer de récepteur en changeant l’adresse. Répond à Q5 pour l’affichage dans des outils existants.

## Reporté

- R1. Decision model (savoir si un workflow est pertinent pour une tâche) : second temps.
- R2. Comparaison de workflows, juges exposés en MCP, boucles d'optimisation d'une fonction de coût : à terme.
- R3. Spec propre du format : plus tard, si on pousse l'idée au-delà de la compatibilité Claude Code.
