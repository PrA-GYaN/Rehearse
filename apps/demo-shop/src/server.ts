import pg from 'pg'
import { createApp } from './app.ts'

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
createApp(db).listen(Number(process.env.PORT ?? 3000), '127.0.0.1')
