-- ════════════════════════════════════════════════════════════════════
--  Trucks2U — Where trucks are
--  While a driver is on the clock with the app open, the phone sends its location every few
--  minutes ("gps" events), and status taps carry the location too. The live map shows each
--  truck where it was last seen. (All-day tracking with the phone locked needs the phone app.)
-- ════════════════════════════════════════════════════════════════════
alter table public.events drop constraint events_kind;
alter table public.events add constraint events_kind check (kind in ('clock_in', 'clock_out', 'break_start', 'break_end', 'adjust', 'gps') or kind like 'status:%');
create index events_gps on public.events (at) where kind = 'gps';
