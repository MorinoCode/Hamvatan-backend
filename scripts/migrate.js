import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pool } from '../src/db/pool.js'

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations')

/**
 * اجرای migrationهای شماره‌دار. هر فایل فقط یک بار و در یک تراکنش اجرا می‌شود؛
 * checksum فایل‌های اجراشده نگه داشته می‌شود تا تغییر تاریخچه بی‌صدا نماند.
 * advisory lock از اجرای هم‌زمان دو نمونه جلوگیری می‌کند.
 */
export async function runMigrations({ log = console.log } = {}) {
  const client = await pool.connect()
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    await client.query("SELECT pg_advisory_lock(hashtext('tillsamans_schema_migrations'))")

    const files = (await readdir(migrationsDir))
      .filter((file) => /^\d+.*\.sql$/.test(file))
      .sort()

    const { rows: appliedRows } = await client.query('SELECT version, checksum FROM schema_migrations')
    const applied = new Map(appliedRows.map((row) => [row.version, row.checksum]))

    for (const file of files) {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8')
      // checksum مستقل از خط‌پایان است: checkout ویندوز/لینوکس نباید تاریخچه را
      // «تغییرکرده» نشان دهد. `.gitattributes` هم LF را تضمین می‌کند.
      const checksum = createHash('sha256')
        .update(sql.replace(/\r\n/g, '\n'))
        .digest('hex')
      const previous = applied.get(file)

      if (previous) {
        if (previous !== checksum) {
          throw new Error(`migration ${file} پس از اجرا تغییر کرده است (checksum mismatch)`)
        }
        continue
      }

      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ])
        await client.query('COMMIT')
        log(`✓ migration ${file}`)
      } catch (error) {
        await client.query('ROLLBACK')
        throw new Error(`migration ${file} شکست خورد: ${error.message}`, { cause: error })
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('tillsamans_schema_migrations'))").catch(() => {})
    client.release()
  }
}
