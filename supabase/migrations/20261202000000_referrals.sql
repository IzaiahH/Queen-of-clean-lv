-- Referral tracking: who sent this customer to us.
-- Additive: one column with an empty default; nothing existing changes.
alter table customers add column if not exists referred_by text not null default '';
