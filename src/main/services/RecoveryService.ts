import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import zlib from 'zlib'
import { pipeline } from 'stream/promises'
import { PrismaClient } from '@prisma/client'
import { backupService } from './BackupService'

export class RecoveryService {
  private static instance: RecoveryService

  private constructor() {}

  public static getInstance(): RecoveryService {
    if (!RecoveryService.instance) {
      RecoveryService.instance = new RecoveryService()
    }
    return RecoveryService.instance
  }

  /**
   * Restaure une sauvegarde de la base de données.
   * @param filename Nom du fichier de sauvegarde (ex: backup-2026-03-13T06-18-58-000Z.db.gz)
   */
  public async restoreBackup(filename: string): Promise<{ success: boolean; error?: string }> {
    const backupPath = path.join(backupService.backupsDir, filename)
    const tempRestorePath = `${backupService.dbPath}.restore`
    const manifest = backupService.getManifest()
    const metadata = manifest[filename]

    try {
      // 1. Vérifications préliminaires
      if (!fs.existsSync(backupPath)) {
        throw new Error(`Fichier de sauvegarde introuvable : ${filename}`)
      }

      if (!metadata) {
        throw new Error(`Métadonnées introuvables pour le backup : ${filename}`)
      }

      // 2. Vérification de l'intégrité du fichier compressé (Checksum)
      console.log(`[RecoveryService] Vérification de l'intégrité de ${filename}...`)
      const actualChecksum = await this.calculateSHA256(backupPath)
      if (actualChecksum !== metadata.checksum) {
        throw new Error(`Checksum invalide ! Le fichier est peut-être corrompu.`)
      }

      // 3. Décompression vers un fichier temporaire
      console.log(`[RecoveryService] Décompression de la sauvegarde...`)
      const source = fs.createReadStream(backupPath)
      const destination = fs.createWriteStream(tempRestorePath)
      const gunzip = zlib.createGunzip()

      await pipeline(source, gunzip, destination)

      // 4. Validation du schéma Prisma
      console.log(`[RecoveryService] Validation du schéma de la base restaurée...`)
      const isValid = await this.validateDatabaseSchema(tempRestorePath)
      if (!isValid) {
        throw new Error(`La base de données restaurée est invalide ou incompatible avec le schéma actuel.`)
      }

      // 5. Swap atomique
      console.log(`[RecoveryService] Remplacement de la base de données active...`)
      
      // On renomme l'existante en .old par sécurité
      const oldDbPath = `${backupService.dbPath}.old`
      if (fs.existsSync(backupService.dbPath)) {
        fs.renameSync(backupService.dbPath, oldDbPath)
      }

      try {
        fs.renameSync(tempRestorePath, backupService.dbPath)
        // Si tout s'est bien passé, on peut supprimer le .old
        if (fs.existsSync(oldDbPath)) {
          fs.unlinkSync(oldDbPath)
        }
      } catch (renameError) {
        // En cas d'erreur de swap, on tente de remettre l'ancienne
        if (fs.existsSync(oldDbPath)) {
          fs.renameSync(oldDbPath, backupService.dbPath)
        }
        throw renameError
      }

      console.log(`[RecoveryService] Restauration réussie !`)
      return { success: true }

    } catch (error: any) {
      console.error(`[RecoveryService] Erreur lors de la restauration :`, error)
      
      // Nettoyage si besoin
      if (fs.existsSync(tempRestorePath)) {
        fs.unlinkSync(tempRestorePath)
      }

      return { success: false, error: error.message }
    }
  }

  private calculateSHA256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256')
      const stream = fs.createReadStream(filePath)
      stream.on('data', (data) => hash.update(data))
      stream.on('end', () => resolve(hash.digest('hex')))
      stream.on('error', (err) => reject(err))
    })
  }

  /**
   * Tente de se connecter à la DB temporaire et d'exécuter une requête simple.
   */
  private async validateDatabaseSchema(dbPath: string): Promise<boolean> {
    // On crée une instance temporaire de Prisma pointant vers le fichier restauré
    const tempPrisma = new PrismaClient({
      datasources: {
        db: {
          url: `file:${dbPath}`
        }
      }
    })

    try {
      // On tente de lire une table simple (User par exemple)
      await tempPrisma.user.findFirst()
      return true
    } catch (error) {
      console.error(`[RecoveryService] Échec de validation du schéma :`, error)
      return false
    } finally {
      await tempPrisma.$disconnect()
    }
  }
}

export const recoveryService = RecoveryService.getInstance()
