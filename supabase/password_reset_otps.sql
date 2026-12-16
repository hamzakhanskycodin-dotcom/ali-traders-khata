-- Run this once in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run.
--
-- Stores ONE pending password-reset code per phone number. Only a keyed hash of the
-- code is stored (never the code itself). Only the server (service_role key) can read
-- or write this table: row level security is on and no policy is created, so the app's
-- public/anon key can never touch it.

create table if not exists public.password_reset_otps (
  phone             text primary key,                      -- normalized, e.g. +923703917066
  code_hash         text        not null,                  -- HMAC-SHA256(OTP_SECRET, phone:code)
  expires_at        timestamptz not null,                  -- 10 minutes after sending
  attempts          integer     not null default 0,        -- wrong guesses on the current code
  last_sent_at      timestamptz not null default now(),    -- for the 60 second resend cooldown
  send_count        integer     not null default 1,        -- codes sent in the current hour
  send_window_start timestamptz not null default now(),    -- start of that hour
  created_at        timestamptz not null default now()
);

alter table public.password_reset_otps enable row level security;

revoke all on public.password_reset_otps from anon, authenticated;
