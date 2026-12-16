# Profils de harnais

Un client peut fournir un profil de configuration à `dw run`, `dw resume` et `dw builder` dans la variable `DW_HARNESS_CONFIG`. Chaque exécution utilise les profils du client pour les harnais qu’elle lance. La politique `--permissions` continue de définir les harnais et les modèles autorisés.

## Format

```json
{
  "version": 1,
  "revision": "profil-local-v3",
  "executors": {
    "opencode": {
      "provider": {
        "id": "lmstudio",
        "name": "LM Studio",
        "baseURL": "http://127.0.0.1:1234/v1",
        "adapter": "openai-compatible",
        "models": ["mon-modele"]
      },
      "permissions": {
        "mode": "write",
        "tools": { "deny": ["bash"] }
      },
      "skills": [
        { "name": "notes", "path": "/chemin/vers/notes/SKILL.md" }
      ],
      "mcpServers": {
        "docs": { "url": "https://exemple.test/mcp" }
      }
    }
  }
}
```

Un fournisseur accepte aussi `apiKey`. Pour Claude Code, `apiKeyMode` vaut `api-key` ou `bearer` pour une passerelle Anthropic compatible. Un fournisseur OpenCode peut utiliser l’adaptateur `openai-compatible`, `openai` ou `anthropic`. Avec un modèle du catalogue et sans endpoint personnalisé, laisse le champ `adapter` absent pour conserver l’adaptateur natif. Les modèles du fournisseur OpenCode sont des identifiants sans le préfixe du fournisseur, par exemple `mon-modele`. Dans le script et dans la politique de modèles autorisés, le même modèle se sélectionne avec `lmstudio/mon-modele`.

Un serveur MCP local accepte `command`, `args` et `env`. Un serveur MCP HTTP accepte `url` et `headers`. Place les jetons et mots de passe dans les champs d’authentification, variables et en-têtes prévus. Le CLI retire l’enveloppe `DW_HARNESS_CONFIG` de son environnement avant d’instancier les harnais. Il transmet les identifiants au processus concerné et masque les valeurs qu’il retrouve dans les événements ou les résultats.

## Effet sur les agents

Le profil de permissions fixe ce que l’agent peut demander. Le mode lecture seule prévaut, les listes d’autorisation s’intersectent et les interdictions se cumulent. Les limites du harnais continuent de produire des événements `permission.gap`. Un profil de lecture seule fait retirer les serveurs MCP gérés pour l’appel.

Un appel peut choisir les ressources du profil par nom.

```js
return await agent("Rédige une fiche à partir de la documentation.", {
  dw: { skills: ["notes"], mcpServers: ["docs"] }
})
```

Un champ absent prend les ressources disponibles dans le profil. Une liste vide n’en prend aucune. Chaque nom explicite doit être défini dans le profil actif du harnais. Pour un skill, le chemin peut viser directement un fichier Markdown ou un dossier contenant `SKILL.md`. Le runtime ajoute le texte sélectionné aux instructions de l’agent. Le skill seul ne donne pas de permission supplémentaire.

Le builder utilise le fournisseur et le modèle configurés, avec une politique de lecture seule sans outils d’agent. Avec un endpoint personnalisé OpenCode, le runtime vérifie la réponse comme du JSON textuel, ce qui permet d’utiliser un modèle dépourvu d’appels d’outils.

Le journal utilise une empreinte des réglages effectifs et du contenu des skills sélectionnés pour éviter de réutiliser un appel incompatible. L’empreinte exclut les valeurs des clés API, variables et en-têtes. Le client peut changer la `revision` non secrète après une modification d’identifiants.

## Particularités des harnais

- **Claude Code** accepte une passerelle compatible avec l’API Anthropic. Le profil MCP utilise `strictMcpConfig` pour appliquer la sélection. Le SDK peut hériter de hooks et des règles administrées, ce qui limite la garantie de lecture seule. [Référence du SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript) · [Variables d’environnement Claude Code](https://code.claude.com/docs/en/env-vars)
- **Codex** utilise l’API Responses avec un fournisseur personnalisé. La sélection MCP locale ou HTTP est vérifiée avant l’appel, et les serveurs hérités non sélectionnés sont désactivés dans le processus du run. Les listes abstraites d’outils restent partiellement prises en charge. [Configuration de Codex](https://learn.chatgpt.com/docs/config-file/config-reference) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- **OpenCode 1.x** configure les fournisseurs, modèles et serveurs MCP sur le serveur local lancé par le runtime. Le runtime masque les outils MCP hors sélection dans la session de l’agent. OpenCode peut encore démarrer des connexions héritées et exécuter ses plugins. Un événement signale cet écart. [Fournisseurs OpenCode 1.x](https://opencode.ai/v1/docs/providers/) · [MCP dans OpenCode 1.x](https://opencode.ai/v1/docs/mcp-servers/)

Références vérifiées le 16 décembre 2026.
