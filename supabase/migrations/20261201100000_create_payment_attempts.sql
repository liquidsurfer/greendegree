-- Payment attempts for the hosted checkout flow.
-- One row per try, shared by every future merchant (tenant_id).
-- The Cloudflare function writes with the Supabase service role key, which
-- bypasses row level security. The anon and publishable keys cannot read or
-- write this table. Do not put the service role key in browser code.

create table public.payment_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null,
  attempt_id uuid not null,
  provider text not null default 'yoco',
  checkout_id text,
  payment_id text,
  amount_cents integer not null check (amount_cents > 0),
  currency char(3) not null default 'ZAR',
  status text not null check (status in ('created', 'succeeded', 'failed', 'cancelled', 'abandoned')),
  provider_status text,
  error_code text,
  error_message text,
  processing_mode text check (processing_mode in ('live', 'test', 'unknown')),
  last_source text check (last_source in ('checkout', 'return', 'webhook')),
  history text,
  metadata jsonb not null default '{}'::jsonb,
  attempted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, attempt_id)
);

comment on table public.payment_attempts is
  'One row per checkout attempt. status moves created -> succeeded | failed | cancelled | abandoned. A succeeded row is never downgraded.';

comment on column public.payment_attempts.tenant_id is
  'Merchant or client that owns the attempt. green° uses greendegree.';

comment on column public.payment_attempts.attempt_id is
  'Id we generate before calling the provider. Also sent as checkout metadata so webhooks can find the row.';

comment on column public.payment_attempts.provider is
  'Payment provider. yoco today; the column is here so a later backend can record other providers in the same table.';

comment on column public.payment_attempts.amount_cents is
  'Integer minor units. ZAR 150.00 is 15000.';

create index payment_attempts_tenant_status_attempted_idx
  on public.payment_attempts (tenant_id, status, attempted_at desc);

create unique index payment_attempts_tenant_checkout_uidx
  on public.payment_attempts (tenant_id, checkout_id)
  where checkout_id is not null;

create index payment_attempts_tenant_payment_idx
  on public.payment_attempts (tenant_id, payment_id)
  where payment_id is not null;

create or replace function public.set_payment_attempt_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger payment_attempts_set_updated_at
  before update on public.payment_attempts
  for each row
  execute function public.set_payment_attempt_updated_at();

alter table public.payment_attempts enable row level security;
