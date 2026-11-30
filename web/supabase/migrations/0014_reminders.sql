-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Night-before reminders
--  Every hour, Supabase calls the notify function with event "remind". The function only acts at
--  6 PM California time: drivers booked for tomorrow who haven't confirmed get "are you still coming?".
--  The call carries a secret (saved in Supabase Vault as t2u_cron_secret, and as the function's
--  CRON_SECRET) so nobody else can trigger it. Set both with: npm run setup-reminders
--  (Skipped where pg_cron isn't available, e.g. the practice database used by the tests.)
-- ════════════════════════════════════════════════════════════════════
do $do$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net;
    perform cron.schedule('t2u-reminders', '0 * * * *', $cmd$
      select net.http_post(
        url := 'https://dtjwyycplzlbhxqrefru.supabase.co/functions/v1/notify',
        headers := jsonb_build_object('content-type', 'application/json',
          'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 't2u_cron_secret')),
        body := '{"event":"remind"}'::jsonb)
    $cmd$);
  end if;
end $do$;
