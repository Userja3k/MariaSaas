import { app } from 'electron'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import zlib from 'zlib'
import { pipeline } from 'stream/promises'

export class BackupService {
  private static instance: BackupService
  public backupsDir: string
  public dbPath: string
  private manifestPath: string
  private schemaVersion: string = '1.0.0'

  private constructor() {
    this.backupsDir = path.join(app.getPath('userData'), 'backups')
    
    // Chemin de la DB source (même logique que dans prisma.ts)
    this.dbPath = app.isPackaged
      ? path.join(app.getPath('userData'), 'mariasaas.db')
      : path.join(__dirname, '../../prisma/dev.db')
    
    this.manifestPath = path.join(this.backupsDir, 'manifest.json')
    this.ensureBackupsDirExists()
  }

  public static getInstance(): BackupService {
    if (!BackupService.instance) {
      BackupService.instance = new BackupService()
    }
    return BackupService.instance
  }

  private ensureBackupsDirExists(): void {
    if (!fs.existsSync(this.backupsDir)) {
      fs.mkdirSync(this.backupsDir, { recursive: true })
      console.log(`[BackupService] Dossier de backups créé : ${this.backupsDir}`)
    }
  }

  /**
   * Crée une sauvegarde compressée de la base de données SQLite.
   */
  public async createBackup(): Promise<{ success: boolean; path?: string; checksum?: string; error?: string }> {
    try {
      if (!fs.existsSync(this.dbPath)) {
        return { success: false, error: `Base de données source introuvable : ${this.dbPath}` }
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backupFileName = `backup-${timestamp}.db.gz`
      const targetPath = path.join(this.backupsDir, backupFileName)
      const tempPath = `${this.dbPath}.tmp`

      // 1. Snapshot atomique (Copie simple du fichier SQLite)
      // Note: SQLite peut être actif, mais une copie FS reste généralement fonctionnelle pour un backup à chaud.
      // Pour une sécurité absolue en prod, on pourrait utiliser SQLITE VACUUM INTO, mais ici on reste simple et efficace.
      fs.copyFileSync(this.dbPath, tempPath)

      // 2. Compression gzip via Stream
      const source = fs.createReadStream(tempPath)
      const destination = fs.createWriteStream(targetPath)
      const gzip = zlib.createGzip()

      await pipeline(source, gzip, destination)

      // 3. Génération du Checksum SHA-256 du fichier compressé
      const checksum = await this.calculateSHA256(targetPath)

      // 4. Nettoyage du fichier temporaire
      fs.unlinkSync(tempPath)

      // 5. Mise à jour du Manifest
      const size = fs.statSync(targetPath).size
      await this.updateManifestEntry(backupFileName, {
        checksum,
        createdAt: new Date().toISOString(),
        schemaVersion: this.schemaVersion,
        size
      })

      // 6. Rotation (GFS)
      await this.rotateBackups()

      console.log(`[BackupService] Sauvegarde réussie : ${backupFileName} (SHA-256: ${checksum})`)

      return { 
        success: true, 
        path: targetPath, 
        checksum: checksum 
      }
    } catch (error: any) {
      console.error(`[BackupService] Erreur lors de la sauvegarde :`, error)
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

  private async rotateBackups(): Promise<void> {
    const files = fs.readdirSync(this.backupsDir)
      .filter(f => f.endsWith('.gz'))
      .map(f => {
        const filePath = path.join(this.backupsDir, f)
        const stats = fs.statSync(filePath)
        return {
          name: f,
          path: filePath,
          date: stats.mtime
        }
      })
      .sort((a, b) => b.date.getTime() - a.date.getTime())

    if (files.length === 0) return

    const toKeep = new Set<string>()
    
    // Groupes de rétention
    const dailies = new Map<string, typeof files[0]>() // YYYY-MM-DD
    const weeklies = new Map<string, typeof files[0]>() // YYYY-WW (Semaine ISO)
    const monthlies = new Map<string, typeof files[0]>() // YYYY-MM

    files.forEach(file => {
      const d = file.date
      const dayKey = d.toISOString().split('T')[0]
      
      // Calcul de la semaine ISO (simplifié)
      const jan1 = new Date(d.getFullYear(), 0, 1)
      const weekNum = Math.ceil((((d.getTime() - jan1.getTime()) / 86400000) + jan1.getDay() + 1) / 7)
      const weekKey = `${d.getFullYear()}-W${weekNum}`
      
      const monthKey = `${d.getFullYear()}-${d.getMonth() + 1}`

      // On garde le plus récent pour chaque période
      if (!dailies.has(dayKey)) dailies.set(dayKey, file)
      if (!weeklies.has(weekKey)) weeklies.set(weekKey, file)
      if (!monthlies.has(monthKey)) monthlies.set(monthKey, file)
    })

    // 1. Sélectionner les 7 derniers jours
    Array.from(dailies.values()).slice(0, 7).forEach(f => toKeep.add(f.path))

    // 2. Sélectionner les 4 dernières semaines
    Array.from(weeklies.values()).slice(0, 4).forEach(f => toKeep.add(f.path))

    // 3. Sélectionner les 6 derniers mois
    Array.from(monthlies.values()).slice(0, 6).forEach(f => toKeep.add(f.path))

    // Toujours garder la sauvegarde la plus récente même si elle ne rentre pas dans les clous
    if (files.length > 0) toKeep.add(files[0].path)

    // Suppression des fichiers non retenus et nettoyage manifest
    let manifestChanged = false
    const manifest = this.getManifest()

    for (const file of files) {
      if (!toKeep.has(file.path)) {
        try {
          fs.unlinkSync(file.path)
          if (manifest[file.name]) {
            delete manifest[file.name]
            manifestChanged = true
          }
          console.log(`[BackupService] Rotation (GFS) : suppression de ${file.name}`)
        } catch (err) {
          console.error(`[BackupService] Erreur suppression ${file.name}:`, err)
        }
      }
    }

    if (manifestChanged) {
      this.saveManifest(manifest)
    }
  }

  public getManifest(): Record<string, any> {
    try {
      if (fs.existsSync(this.manifestPath)) {
        return JSON.parse(fs.readFileSync(this.manifestPath, 'utf-8'))
      }
    } catch (e) {
      console.error('[BackupService] Erreur lecture manifest:', e)
    }
    return {}
  }

  private saveManifest(manifest: Record<string, any>): void {
    try {
      fs.writeFileSync(this.manifestPath, JSON.stringify(manifest, null, 2))
    } catch (e) {
      console.error('[BackupService] Erreur écriture manifest:', e)
    }
  }

  private async updateManifestEntry(filename: string, metadata: any): Promise<void> {
    const manifest = this.getManifest()
    manifest[filename] = metadata
    this.saveManifest(manifest)
  }
}

export const backupService = BackupService.getInstance()
