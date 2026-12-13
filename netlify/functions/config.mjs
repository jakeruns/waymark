// Tells the browser whether accounts are on, and where to sign in. The Supabase URL and publishable
// (anon) key are public by design: what each person can read or write is enforced by row-level security.
import { json, accountsOn } from '../lib/common.mjs';

export default async () => json(accountsOn()
  ? { accounts: true, supabaseUrl: process.env.SUPABASE_URL.replace(/\/$/, ''), supabaseKey: process.env.SUPABASE_ANON_KEY }
  : { accounts: false });

export const config = { path: '/api/config' };
