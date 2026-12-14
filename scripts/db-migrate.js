import { closePool } from '../src/db/pool.js'
import { runMigrations } from './migrate.js'

try {
  await runMigrations()
} finally {
  await closePool()
}
