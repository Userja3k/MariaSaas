# Système de Sauvegarde Automatique

Ce document résume l'implémentation du système de sauvegarde automatique de la base de données SQLite pour l'application MariaSaas.

## Objectif
Assurer la pérennité des données en créant des copies de sauvegarde robustes, compressées et vérifiées.

## Fonctionnalités Implémentées

### 1. Service de Sauvegarde (`BackupService.ts`)
- **Snapshot SQLite** : Création d'une copie atomique du fichier de base de données.
- **Compression Gzip** : Utilisation de `zlib` pour réduire l'espace disque occupé par les sauvegardes.
- **Checksum SHA-256** : Génération d'un hachage unique pour chaque sauvegarde afin de garantir l'intégrité des données lors de la restauration.
- **Rotation des sauvegardes (Politique GFS)** : Conservation intelligente pour optimiser l'espace :
    - Les 7 dernières sauvegardes quotidiennes.
    - Les 4 dernières sauvegardes hebdomadaires.
    - Les 6 dernières sauvegardes mensuelles.
- **Manifeste d'Intégrité (`manifest.json`)** : Un fichier JSON contenant les métadonnées de chaque sauvegarde pour vérification :
    - `checksum` (SHA-256)
    - `createdAt`
    - `schemaVersion`
    - `size`

### 2. Emplacement du stockage
Les sauvegardes sont stockées dans le dossier utilisateur de l'application :
`app.getPath('userData')/backups/`

### 3. Automatisation
- **Déclenchement au démarrage** : La sauvegarde est lancée automatiquement à chaque lancement de l'application dans `src/main/index.ts`.

## Détails Techniques
- **Fichier source** : `src/main/services/BackupService.ts`
- **Intégration** : `src/main/index.ts` (section `app.whenReady()`)

---

## Système de Restauration (`RecoveryService.ts`)

Un service de restauration a été implémenté pour permettre de rétablir une sauvegarde en toute sécurité.

### Processus de restauration
1. **Sélection** : Identification du fichier de sauvegarde et de ses métadonnées dans le manifeste.
2. **Vérification d'Intégrité** : Le checksum SHA-256 du fichier compressé est recalculé et comparé à celui du manifeste.
3. **Décompression** : Le fichier est extrait dans un emplacement temporaire (`.restore`).
4. **Validation Prisma** : Une instance temporaire de Prisma tente de se connecter à la base extraite et effectue une requête de test pour valider la structure.
5. **Swap Atomique** : Si toutes les étapes réussissent :
   - La base active est renommée en `.old`.
   - La base restaurée prend la place de la base active.
   - En cas de succès final, la base `.old` est supprimée. En cas d'échec de renommage, l'ancienne base est remise en place.

### Sécurité
- Ne procède jamais à un écrasement direct sans validation préalable.
- Garantit l'intégrité des données avant le remplacement.

---
Document généré le 13 mars 2026.
