// Tells the browser which optional features are on. The Supabase URL and publishable (anon) key are
// public by design: what each person can read or write is enforced by row-level security.
import { json, accountsOn } from '../lib/common.mjs';

export default async () => {
  const feedback = process.env.WAYMARK_FEEDBACK === 'on', garmin = !!(process.env.GARMIN_CLIENT_ID && process.env.GARMIN_CLIENT_SECRET);
  return json(accountsOn()
    ? { accounts: true, feedback, garmin, supabaseUrl: process.env.SUPABASE_URL.replace(/\/$/, ''), supabaseKey: process.env.SUPABASE_ANON_KEY }
    : { accounts: false, feedback });
};

export const config = { path: '/api/config' };
