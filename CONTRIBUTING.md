# Contribuer

Ce guide décrit comment proposer une modification : branches, commits, pull
requests et règles qui protègent `main`.

## Le principe : `main` = la prod

- **Chaque push sur `main` part en production** : le workflow
  [`deploy.yml`](.github/workflows/deploy.yml) se connecte au VPS, fait
  `git pull`, `npm ci`, `npm run build` puis redémarre pm2.
- **Pas de branche `dev`** : il n'y a pas d'environnement de pré-prod. Une
  branche `dev` ne serait testée nulle part de plus que votre machine ; elle
  ajouterait juste une étape de fusion.
- **Personne ne pousse directement sur `main`**. Tout passe par une pull request,
  même un correctif d'une ligne. La PR est le seul endroit où le code est relu
  et vérifié (CI) avant d'être déployé.

```
main ──●────────────●──────────●──▶  (déployé à chaque merge)
        \          / \        /
         feat/…  ─●   fix/… ─●
```

## Démarrer

```bash
npm install          # client + serveur (workspaces)
npm run serve        # build le client puis lance le serveur sur :3000
```

Développement avec rechargement à chaud : `npm run dev:server` et
`npm run dev:client` dans deux terminaux (voir le [README](README.md)).

Avant de pousser :

```bash
npm run typecheck    # TypeScript client + serveur
npm run build        # le build doit passer (c'est ce que fait la prod)
```

## Branches

Une branche = un sujet, courte durée de vie, partie de `main` **à jour** :

```bash
git switch main && git pull
git switch -c feat/chat-emojis
```

Nommage : `type/description-courte`, en kebab-case, sans accents.

| Préfixe     | Pour                                         | Exemple                     |
|-------------|----------------------------------------------|-----------------------------|
| `feat/`     | nouvelle fonctionnalité                      | `feat/lien-invitation`      |
| `fix/`      | correction de bug                            | `fix/gif-saccades`          |
| `perf/`     | amélioration de performance                  | `perf/pieces-bitmaps`       |
| `refactor/` | restructuration sans changement de comportement | `refactor/board-layers`  |
| `docs/`     | documentation uniquement                     | `docs/contributing`         |
| `chore/`    | outillage, dépendances, config               | `chore/maj-vite`            |
| `ci/`       | workflows GitHub Actions, déploiement        | `ci/check-pr`               |

- Si `main` a avancé pendant votre travail : `git fetch && git rebase origin/main`
  (puis `git push --force-with-lease` **sur votre branche uniquement**).
- La branche est supprimée après le merge.

## Commits

Format [Conventional Commits](https://www.conventionalcommits.org/fr/), en
français :

```
type(portée): résumé à l'impératif, sans point final

Corps optionnel : le *pourquoi* du changement, ce qui n'est pas évident
en lisant le diff. Lignes de 72 caractères max.
```

- **type** : les mêmes que les préfixes de branche (`feat`, `fix`, `perf`,
  `refactor`, `docs`, `chore`, `ci`), plus `test` et `style` (mise en forme).
- **portée** (optionnelle) : `client`, `server`, `shared`, `deploy`, `docs`…
- **résumé** : 72 caractères max, à l'impératif (« ajoute », « corrige »).

Exemples :

```
feat(client): ajoute l'import de GIF animés
fix(server): libère les pièces tenues quand un joueur se déconnecte
perf(client): pré-découpe les pièces en bitmaps
```

Bonnes pratiques :

- Des commits **atomiques** : un changement logique par commit, qui compile.
- Ne commitez pas un `package-lock.json` modifié par accident (installez avec
  `npm ci` si vous ne changez pas de dépendance).
- Jamais de secret (clé SSH, `.env`…) dans un commit.

## Pull requests

1. Poussez votre branche et ouvrez une PR **vers `main`**.
2. **Titre** au format d'un commit (`feat(client): …`) : avec le squash merge,
   ce titre devient le commit sur `main`.
3. **Description** :
   - **Quoi / pourquoi** : le problème et la solution retenue.
   - **Comment tester** : étapes concrètes (ex. « créer une partie Difficile,
     rejoindre depuis un 2e onglet, déplacer un bloc »).
   - **Captures** pour tout changement visible ; **mesures avant/après** pour
     une PR `perf`.
4. Vérifiez vous-même avant de demander une relecture :
   - la CI est verte (typecheck + build) ;
   - testé à **plusieurs onglets** (c'est un jeu multijoueur) ;
   - testé en **affichage mobile** si l'UI change.
5. Merge en **squash** une fois la CI verte et les conversations résolues. Le
   déploiement part tout seul.

Une PR doit rester petite et ciblée. Si elle mélange deux sujets, découpez-la.

## Règles de protection de `main`

Configurées sur GitHub (*Settings → Branches → Branch protection rules*, ou en
*Ruleset*) :

| Règle | Pourquoi |
|---|---|
| Pull request obligatoire avant merge | `main` = prod : rien n'y arrive sans PR. |
| Vérification `build` (workflow [CI](.github/workflows/ci.yml)) requise | Un code qui ne compile pas ne part pas en prod. |
| Branche à jour avec `main` avant merge | La CI a testé exactement ce qui sera déployé. |
| Conversations résolues avant merge | Aucune remarque de relecture oubliée. |
| Historique linéaire (squash merge uniquement) | Un commit par PR sur `main`, facile à lire et à annuler. |
| Force-push et suppression de `main` interdits | L'historique de prod ne se réécrit pas. |
| Suppression auto des branches après merge | Le dépôt reste propre. |

Nombre d'approbations requises : **0** tant que le projet n'a qu'un
mainteneur (GitHub ne permet pas d'approuver sa propre PR). Passez-le à **1**
dès qu'il y a un deuxième contributeur régulier.

## Incident en prod

Pas de correction à chaud sur le serveur, et pas de push direct sur `main` :

- **Annuler** : bouton *Revert* sur la PR fautive → nouvelle PR → merge. Le
  déploiement remet l'ancienne version en ligne.
- **Corriger** : branche `fix/…` depuis `main`, PR, merge.

Les parties en cours vivent en mémoire : chaque déploiement (redémarrage pm2)
les efface. Évitez de merger pendant que des joueurs sont en partie.
