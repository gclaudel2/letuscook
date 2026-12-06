# Let Us Cook – Android

Projet Android Studio (Kotlin, WebView). Comme l'app iPhone, l'app affiche le site letuscook (GitHub Pages) :
chaque mise à jour du site arrive dans l'app sans republier sur Google Play.

L'app ajoute ce qu'un site ne sait pas faire :
- **minuteurs** : une vraie notification sonne à l'heure, même écran éteint ou appli fermée ;
- **écran allumé** pendant la recette ;
- **IA du téléphone** (Gemini Nano, intégrée à Android) dans l'onglet Analyser, sur les téléphones compatibles :
  Pixel 9 et 10, et quelques modèles haut de gamme récents (Samsung, Honor, OnePlus, OPPO, Xiaomi, vivo…).
  Gratuite, hors ligne, rien ne quitte le téléphone. Sinon : « Sans IA », et « Gemini » avec une clé personnelle ;
- **liens d'invitation** des carnets partagés et liens « IA offerte » : ils ouvrent directement l'app ;
- **« Partager » un lien de recette depuis Chrome** vers Let Us Cook : la recette est analysée tout de suite ;
- appareil photo, partage Android, liens e-mail / SMS / WhatsApp.

Pas encore sur Android : les notifications « nouvelle recette dans un carnet partagé » (il faudrait Firebase).
Les carnets se synchronisent quand même dès que l'app est ouverte.

## Compiler et essayer
1. Android Studio › File › Open › ce dossier ; laisser « Gradle Sync » se terminer.
2. Run ▶ sur un téléphone Android (mode développeur + débogage USB) ou un émulateur.
   L'IA du téléphone ne marche que sur un vrai téléphone compatible (pas sur l'émulateur).

## Publier sur Google Play
1. Build › Generate Signed App Bundle › Android App Bundle (même méthode que Let Us PDF : fichier `keystore.properties`
   et clé `.jks` à côté du projet, jamais publiés).
2. Play Console : créer l'app « Let Us Cook » (com.letusgeek.letuscook), importer le `.aab`, remplir la fiche.
3. **Liens d'invitation qui ouvrent l'app directement** : Play Console › Test et publication › Intégrité de l'appli ›
   Signature de l'appli → copier l'empreinte **SHA-256** du certificat de signature.
   Sur Cloudflare (Worker du relais) › Settings › Variables : ajouter `ANDROID_CERT_SHA256` = cette empreinte.
   Sans cette étape, les liens marchent quand même (une page « Ouverture de Let Us Cook… » s'affiche un instant).

## Mettre à jour l'app
Seulement si le code Android change : augmenter `versionCode` et `versionName` dans `app/build.gradle.kts`.
Les changements du site n'ont pas besoin d'une nouvelle version de l'app.
