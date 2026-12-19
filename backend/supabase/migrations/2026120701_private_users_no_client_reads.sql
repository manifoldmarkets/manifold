-- Supabase tokens (minted by getsupabasetoken, valid 24h) could read the
-- holder's private_users row, including the API key. No client reads this
-- table through Supabase; the web app and bots use the API's me/private.
-- With RLS on and no policy, anon and authenticated roles read nothing.
-- Meant to be run by hand in prod during the 2026-12-07 API key incident.
drop policy if exists "private read" on private_users;
