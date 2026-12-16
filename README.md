# Flouze — solde réel

Appli web installable (PWA) pour noter chaque dépense en quelques secondes et savoir **combien il reste vraiment** sur le compte, même quand la banque débite la carte avec retard (débit différé).

**Solde réel = solde affiché par la banque − dépenses notées mais pas encore débitées.**

## Utilisation
1. Au premier lancement, taper le solde affiché par l'appli bancaire.
2. À chaque paiement : taper le montant, choisir une catégorie, puis **Enregistrer**. Le bouton 📷 lit le total d'une photo de ticket (il faut Internet pour ça).
3. Onglet **Récurrent** : déclarer une fois les charges fixes (loyer, électricité, abonnements…) et les rentrées (salaire), avec leur fréquence, **sans date précise**. Chaque charge est comptée dans son mois : tant qu'elle n'est pas marquée « passée », elle est déjà retirée du grand chiffre « Après les charges fixes, il te restera ce mois-ci ». Une charge du mois précédent jamais pointée reste affichée.
   Pour un salaire variable, cocher « montant variable » : le montant habituel sert d'estimation, et chaque mois tu saisis le vrai montant.
   **Rappel** : 2 jours avant la fin du mois, un bandeau demande le salaire du mois suivant. Dans Réglages : ajouter ce rappel à Google Agenda (fiable) ou activer les notifications (appli installée ; Android choisit l'heure).
4. Onglet **Stats** : par semaine (du lundi au dimanche) ou par mois, le total, l'évolution sur 8 semaines / 6 mois et le classement des catégories (montant, part, nombre de dépenses, moyenne). Toucher une catégorie affiche son évolution. Les charges fixes sont exclues par défaut (case à cocher).
   Sur l'écran de saisie, les catégories les plus utilisées apparaissent en premier.
5. **Épargne** (bouton dans l'en-tête) : solde du compte épargne, « Mettre de côté », « Retirer », « Corriger le solde ». Les 3 derniers jours du mois, un bandeau propose d'épargner ce qui reste. Un virement crée une opération « en attente » sur le compte courant (à pointer au recalage) et ne compte pas comme une dépense dans les stats.
6. **Historique** : recherche (texte ou montant) ; toucher une opération pour la modifier.
7. **Réglages** : budgets par catégorie (par semaine, jauges dans Stats et rappel après chaque saisie), verrouillage par empreinte (WebAuthn, écran de confidentialité : les données ne sont pas chiffrées), sauvegarde (rappel tous les 30 jours, « Partager » vers Drive).
8. De temps en temps : **Recaler avec la banque**. Taper le nouveau solde affiché et cocher les dépenses et charges fixes qui y apparaissent déjà. En cas d'écart avec ce qui était attendu, l'appli propose de l'ajouter comme dépense non notée.

Les données restent sur le téléphone (localStorage). Pense à **Réglages → Exporter une sauvegarde** régulièrement.

## Installer sur Android
L'appli doit être servie en HTTPS (GitHub Pages, Netlify…). Ouvrir l'adresse dans Chrome, puis **⋮ → Ajouter à l'écran d'accueil / Installer l'application**. Un appui long sur l'icône propose « Nouvelle dépense » et « Scanner un ticket ».

## Fichiers
`index.html`, `style.css`, `app.js` (toute la logique), `sw.js` (hors-ligne), `manifest.webmanifest`, `icons/`.
