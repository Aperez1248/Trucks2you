// Connects to the real database in DATABASE_URL (.env.local). Used by the db: scripts on this computer only.
import pg from 'pg';
import { readFileSync } from 'node:fs';

// Read a line of .env.local exactly as written: the usual .env reader cuts a value at "#", and generated passwords can contain one
export function envLine(name) {
  const line = readFileSync(new URL('../../.env.local', import.meta.url), 'utf8').split(/\r?\n/).find((l) => l.startsWith(name + '='));
  return line ? line.slice(name.length + 1).trim() : process.env[name];
}

export async function connect() {
  const url = envLine('DATABASE_URL'), password = envLine('DATABASE_PASSWORD');
  if (!url || !password) { console.error('DATABASE_URL or DATABASE_PASSWORD is missing from .env.local.'); process.exit(1); }
  const u = new URL(url);   // the address part; the password is added separately
  const client = new pg.Client({ host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username), database: u.pathname.slice(1) || 'postgres', password, ssl: { rejectUnauthorized: false } });
  try { await client.connect(); }
  catch (e) {
    console.error(`Could not connect to the database: ${e.message}`);
    console.error('Check DATABASE_PASSWORD in .env.local: it is the database password you set when the project was made.');
    process.exit(1);
  }
  return client;
}
