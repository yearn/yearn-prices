import 'dotenv/config'
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/db/schema.ts', './src/indexer/db/schema.ts'],
  schemaFilter: ['public', 'dex'],
  tablesFilter: ['!migrations'],
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL as string }
})
