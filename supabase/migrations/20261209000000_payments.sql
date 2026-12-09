-- Phase 4: card payments through Stripe.
-- Additive only: new columns have safe defaults and new tables start empty. Existing payments
-- (cash, Zelle, ...) keep working exactly as before.

-- A customer's Stripe record and the card they saved (brand/last4 only; Stripe keeps the card).
alter table customers add column if not exists stripe_customer_id text;
create unique index if not exists customers_stripe_customer_key on customers(stripe_customer_id) where stripe_customer_id is not null;
alter table customers add column if not exists card_on_file jsonb;          -- { payment_method, brand, last4, exp_month, exp_year, saved_at }
alter table customers add column if not exists autopay boolean not null default false;
alter table customers add column if not exists payment_terms_accepted_at timestamptz;  -- when they agreed to the card terms at checkout

-- What a payment was for, how much was refunded, and the Stripe charge behind it.
alter table payments add column if not exists kind text not null default 'payment';
alter table payments drop constraint if exists payments_kind_check;
alter table payments add constraint payments_kind_check check (kind in ('payment','deposit','cancellation_fee'));
alter table payments add column if not exists refunded_cents integer not null default 0;
alter table payments drop constraint if exists payments_refunded_check;
alter table payments add constraint payments_refunded_check check (refunded_cents >= 0 and refunded_cents <= amount_cents);
alter table payments add column if not exists stripe_payment_intent_id text;
create unique index if not exists payments_stripe_pi_key on payments(stripe_payment_intent_id) where stripe_payment_intent_id is not null;
create index if not exists payments_appointment_idx on payments(appointment_id);

-- Deposit state for a booked visit.
alter table appointments add column if not exists deposit_status text not null default 'none';
alter table appointments drop constraint if exists appointments_deposit_status_check;
alter table appointments add constraint appointments_deposit_status_check
  check (deposit_status in ('none','requested','paid','refunded','forfeited','applied'));

-- Links we send customers to pay or save a card (Stripe Checkout sessions).
create table if not exists payment_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('deposit','card_setup','balance')),
  customer_id uuid not null references customers(id) on delete cascade,
  appointment_id uuid references appointments(id) on delete set null,
  amount_cents integer not null default 0 check (amount_cents >= 0),
  stripe_session_id text unique,
  url text,
  status text not null default 'open' check (status in ('open','completed','expired','cancelled')),
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists payment_requests_appointment_idx on payment_requests(appointment_id);
create index if not exists payment_requests_customer_idx on payment_requests(customer_id);

-- Every Stripe webhook we've handled, so a retried event is never processed twice.
create table if not exists stripe_events (
  id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);

alter table payment_requests enable row level security;
revoke all on payment_requests from anon;
drop policy if exists payment_requests_admin_all on payment_requests;
create policy payment_requests_admin_all on payment_requests for all to authenticated
  using (public.app_role() in ('owner','admin')) with check (public.app_role() in ('owner','admin'));
drop policy if exists payment_requests_office_read on payment_requests;
create policy payment_requests_office_read on payment_requests for select to authenticated
  using (public.app_role() = 'office');

alter table stripe_events enable row level security;
revoke all on stripe_events from anon;
drop policy if exists stripe_events_admin_all on stripe_events;
create policy stripe_events_admin_all on stripe_events for all to authenticated
  using (public.app_role() in ('owner','admin')) with check (public.app_role() in ('owner','admin'));
