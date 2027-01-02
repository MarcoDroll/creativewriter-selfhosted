/**
 * Deno tests for the subscriber lifecycle emails (subscriber-alert.ts).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/subscriber-alert.test.ts
 *
 * The module is pure: the classifier reads one verified Stripe event, the tier check compares it
 * with the `subscription_cache` row read back after the sync, and the builder writes the email.
 * Wiring lives in `stripe/index.ts` (`sendLifecycleAlert`). The webhook branches that return early
 * (foreign_product, orphan, deleted_customer, superseded) send no lifecycle email on purpose: orphan
 * and superseded already alert, the other two are not our subscribers. That is control flow in a
 * handler these specs cannot reach (it needs a signed event and a database), and pinning it by
 * reading the source would need `--allow-read`, which CI's `deno test` does not grant.
 */

import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  buildLifecycleAlert,
  checkTier,
  classifyLifecycle,
  formatMoney,
  type LifecycleEvent,
  type StoredSubscription,
  type SubscriptionLike,
} from '../subscriber-alert.ts';

const BASIC_YEARLY = { id: 'price_basic_y', unit_amount: 3299, currency: 'eur', recurring: { interval: 'year' } };
const BASIC_MONTHLY = { id: 'price_basic_m', unit_amount: 399, currency: 'eur', recurring: { interval: 'month' } };
const PREMIUM_MONTHLY = { id: 'price_prem_m', unit_amount: 999, currency: 'eur', recurring: { interval: 'month' } };
const LEGACY = { id: 'price_legacy', unit_amount: 0, currency: 'eur', recurring: { interval: 'month' } };

const TIERS: Record<string, string> = {
  price_basic_y: 'basic',
  price_basic_m: 'basic',
  price_prem_m: 'premium',
};
const tierForPrice = (priceId: string | undefined) => (priceId && TIERS[priceId]) || 'none';

function sub(overrides: Partial<SubscriptionLike> = {}, price: typeof BASIC_YEARLY = BASIC_YEARLY): SubscriptionLike {
  return {
    id: 'sub_1',
    status: 'active',
    cancel_at_period_end: false,
    cancel_at: null,
    current_period_end: 1_800_000_000,
    items: { data: [{ price, quantity: 1 }] },
    ...overrides,
  };
}

function event(type: string, object: unknown, previous_attributes?: Record<string, unknown>): LifecycleEvent {
  return { id: 'evt_1', type, livemode: true, data: { object, ...(previous_attributes ? { previous_attributes } : {}) } };
}

const updated = (s: SubscriptionLike, prev: Record<string, unknown>) => event('customer.subscription.updated', s, prev);

// --- classifyLifecycle ---

Deno.test('classify: created active → new_subscriber; trialing → new_trial; incomplete → nothing (3DS pending)', () => {
  assertEquals(classifyLifecycle(event('customer.subscription.created', sub())), ['new_subscriber']);
  assertEquals(classifyLifecycle(event('customer.subscription.created', sub({ status: 'trialing' }))), ['new_trial']);
  assertEquals(classifyLifecycle(event('customer.subscription.created', sub({ status: 'incomplete' }))), []);
});

Deno.test('classify: incomplete → active/trialing is the real signup moment', () => {
  assertEquals(classifyLifecycle(updated(sub(), { status: 'incomplete' })), ['new_subscriber']);
  assertEquals(classifyLifecycle(updated(sub({ status: 'trialing' }), { status: 'incomplete' })), ['new_trial']);
});

Deno.test('classify: incomplete → incomplete_expired is an abandoned signup', () => {
  assertEquals(
    classifyLifecycle(updated(sub({ status: 'incomplete_expired' }), { status: 'incomplete' })),
    ['signup_abandoned'],
  );
});

Deno.test('classify: trialing → active is a conversion', () => {
  assertEquals(classifyLifecycle(updated(sub(), { status: 'trialing' })), ['trial_converted']);
});

Deno.test('classify: cancel_at_period_end false → true schedules; true → false withdraws', () => {
  assertEquals(
    classifyLifecycle(updated(sub({ cancel_at_period_end: true }), { cancel_at_period_end: false })),
    ['cancel_scheduled'],
  );
  assertEquals(
    classifyLifecycle(updated(sub({ cancel_at_period_end: false }), { cancel_at_period_end: true })),
    ['cancel_withdrawn'],
  );
});

Deno.test('classify: cancel_at set or cleared counts the same as the period-end flag', () => {
  assertEquals(classifyLifecycle(updated(sub({ cancel_at: 1_800_000_000 }), { cancel_at: null })), ['cancel_scheduled']);
  assertEquals(classifyLifecycle(updated(sub({ cancel_at: null }), { cancel_at: 1_800_000_000 })), ['cancel_withdrawn']);
});

Deno.test('classify: only cancel_at moving (still cancelling) sends nothing', () => {
  assertEquals(classifyLifecycle(updated(sub({ cancel_at: 1_900_000_000 }), { cancel_at: 1_800_000_000 })), []);
});

Deno.test('classify: switching from one cancel flag to the other sends nothing', () => {
  // Before: cancel_at_period_end true; after: cancel_at set instead. Still cancelling.
  assertEquals(
    classifyLifecycle(updated(sub({ cancel_at_period_end: false, cancel_at: 1_800_000_000 }), {
      cancel_at_period_end: true,
      cancel_at: null,
    })),
    [],
  );
});

Deno.test('classify: a different price is a plan change; a quantity-only change is not', () => {
  assertEquals(
    classifyLifecycle(updated(sub({}, PREMIUM_MONTHLY), { items: { data: [{ price: BASIC_MONTHLY, quantity: 1 }] } })),
    ['plan_changed'],
  );
  assertEquals(
    classifyLifecycle(updated(sub(), { items: { data: [{ price: BASIC_YEARLY, quantity: 2 }] } })),
    [],
  );
});

Deno.test('classify: a conversion with a plan change is one event, both kinds', () => {
  const kinds = classifyLifecycle(updated(sub({}, PREMIUM_MONTHLY), {
    status: 'trialing',
    items: { data: [{ price: BASIC_MONTHLY }] },
  }));
  assertEquals(kinds, ['trial_converted', 'plan_changed']);
});

Deno.test('classify: a period roll-over (renewal) sends nothing', () => {
  assertEquals(
    classifyLifecycle(updated(sub(), { current_period_end: 1_700_000_000, current_period_start: 1_670_000_000, latest_invoice: 'in_0' })),
    [],
  );
});

Deno.test('classify: deleted → ended; deleted after an incomplete signup → nothing', () => {
  assertEquals(classifyLifecycle(event('customer.subscription.deleted', sub({ status: 'canceled' }))), ['ended']);
  assertEquals(classifyLifecycle(event('customer.subscription.deleted', sub({ status: 'incomplete_expired' }))), []);
  assertEquals(
    classifyLifecycle(event('customer.subscription.deleted', sub({ status: 'canceled' }), { status: 'incomplete' })),
    [],
  );
});

Deno.test('classify: paused, resumed, payment_failed', () => {
  assertEquals(classifyLifecycle(event('customer.subscription.paused', sub({ status: 'paused' }))), ['paused']);
  assertEquals(classifyLifecycle(event('customer.subscription.resumed', sub())), ['resumed']);
  assertEquals(classifyLifecycle(event('invoice.payment_failed', { attempt_count: 1 })), ['payment_failed']);
});

Deno.test('classify: checkout.session.completed and invoice.paid send nothing', () => {
  assertEquals(classifyLifecycle(event('checkout.session.completed', {})), []);
  assertEquals(classifyLifecycle(event('invoice.paid', {})), []);
});

// --- checkTier ---

const STORED_OK: StoredSubscription = {
  status: 'active',
  tier: 'basic',
  plan: 'yearly',
  priceId: 'price_basic_y',
  subscriptionId: 'sub_1',
  currentPeriodEnd: 1_800_000_000,
  cancelAtPeriodEnd: false,
};

Deno.test('checkTier: matching row → ok', () => {
  assertEquals(checkTier(sub(), STORED_OK, tierForPrice).verdict, 'ok');
});

Deno.test('checkTier: another live subscription won the pick → mismatch naming a possible double charge', () => {
  for (const status of ['active', 'trialing', 'past_due', 'unpaid']) {
    const check = checkTier(sub(), { ...STORED_OK, status, subscriptionId: 'sub_other' }, tierForPrice);
    assertEquals(check.verdict, 'mismatch', status);
    assertStringIncludes(check.reason ?? '', 'double charge');
  }
});

Deno.test('checkTier: a late event for a subscription that has since ended → moved, never a double charge', () => {
  // The row is synced from Stripe's live list: nothing left, or another sub that grants nothing.
  const none = checkTier(sub(), { status: 'none', tier: 'none', currentPeriodEnd: 0, cancelAtPeriodEnd: false }, tierForPrice);
  assertEquals(none.verdict, 'moved');
  const other = checkTier(sub(), { ...STORED_OK, status: 'canceled', subscriptionId: 'sub_older' }, tierForPrice);
  assertEquals(other.verdict, 'moved');
  assert(!(other.reason ?? '').includes('double charge'), other.reason);
});

Deno.test('checkTier: stored tier none → mismatch', () => {
  assertEquals(checkTier(sub(), { ...STORED_OK, tier: 'none' }, tierForPrice).verdict, 'mismatch');
});

Deno.test('checkTier: no row → mismatch', () => {
  assertEquals(checkTier(sub(), null, tierForPrice).verdict, 'mismatch');
});

Deno.test('checkTier: configured tier differs from the stored one → mismatch', () => {
  const check = checkTier(sub({}, PREMIUM_MONTHLY), { ...STORED_OK, priceId: 'price_prem_m', tier: 'basic' }, tierForPrice);
  assertEquals(check.verdict, 'mismatch');
  assertStringIncludes(check.reason ?? '', 'configured as premium');
});

Deno.test('checkTier: a stale event (the same sub, a newer price stored) → moved, not mismatch', () => {
  const check = checkTier(sub({}, BASIC_MONTHLY), { ...STORED_OK, priceId: 'price_prem_m', tier: 'premium' }, tierForPrice);
  assertEquals(check.verdict, 'moved');
});

Deno.test('checkTier: a stale trial event after the conversion was applied → moved', () => {
  assertEquals(checkTier(sub({ status: 'trialing' }), STORED_OK, tierForPrice).verdict, 'moved');
});

Deno.test('checkTier: an unconfigured price → n/a (the product-name fallback stands)', () => {
  const check = checkTier(sub({}, LEGACY), { ...STORED_OK, priceId: 'price_legacy', tier: 'premium' }, tierForPrice);
  assertEquals(check.verdict, 'n/a');
});

Deno.test('checkTier: an unconfigured price stored as none is still a mismatch', () => {
  assertEquals(checkTier(sub({}, LEGACY), { ...STORED_OK, priceId: 'price_legacy', tier: 'none' }, tierForPrice).verdict, 'mismatch');
});

Deno.test('checkTier: a subscription that is not active or trialing → n/a', () => {
  assertEquals(checkTier(sub({ status: 'past_due' }), STORED_OK, tierForPrice).verdict, 'n/a');
});

// --- buildLifecycleAlert ---

const ctx = (e: LifecycleEvent, overrides: Partial<Parameters<typeof buildLifecycleAlert>[1]> = {}) => ({
  event: e,
  customerId: 'cus_1',
  accountEmail: 'a@b.c',
  accountUserId: 'user-uuid',
  stored: STORED_OK,
  tierForPrice,
  ...overrides,
});

Deno.test('build: new subscriber subject names who, plan and price', () => {
  const e = event('customer.subscription.created', sub());
  const alert = buildLifecycleAlert(['new_subscriber'], ctx(e));
  assertEquals(alert.eventName, 'subscriber.new_subscriber');
  assertEquals(alert.subject, '[CreativeWriter] New subscriber: a@b.c, basic yearly €32.99');
  assertStringIncludes(alert.text, 'Tier check: OK');
  assertStringIncludes(alert.text, 'user user-uuid');
  assertStringIncludes(alert.text, 'https://dashboard.stripe.com/customers/cus_1');
});

Deno.test('build: a mismatch leads the subject and the body', () => {
  const e = event('customer.subscription.created', sub());
  const alert = buildLifecycleAlert(['new_subscriber'], ctx(e, { stored: { ...STORED_OK, tier: 'none' } }));
  assert(alert.subject.startsWith('⚠️ Tier mismatch: [CreativeWriter] New subscriber'), alert.subject);
  assert(alert.text.startsWith('⚠️ TIER MISMATCH: stored tier is none'), alert.text);
});

Deno.test('build: two kinds from one event make one email', () => {
  const e = updated(sub({}, PREMIUM_MONTHLY), { status: 'trialing', items: { data: [{ price: BASIC_MONTHLY }] } });
  const alert = buildLifecycleAlert(
    ['trial_converted', 'plan_changed'],
    ctx(e, { stored: { ...STORED_OK, priceId: 'price_prem_m', tier: 'premium', plan: 'monthly' } }),
  );
  assertEquals(alert.subject, '[CreativeWriter] Trial converted + Plan changed: a@b.c, premium monthly €9.99');
  assertStringIncludes(alert.text, 'Plan change: basic monthly €3.99 → premium monthly €9.99');
  assertStringIncludes(alert.text, 'Tier check: OK');
});

Deno.test('build: no stripe_customers row still names the customer', () => {
  const e = event('customer.subscription.deleted', sub({ status: 'canceled', cancellation_details: { reason: 'cancellation_requested' } }));
  const alert = buildLifecycleAlert(['ended'], ctx(e, { accountEmail: null, accountUserId: null, stored: null }));
  assertEquals(
    alert.subject,
    '[CreativeWriter] Subscription ended: cus_1 (no account mapping), basic yearly €32.99',
  );
  assertStringIncludes(alert.text, 'Reason: cancellation_requested');
  assertStringIncludes(alert.text, 'subscription_cache (read after the sync): no row');
  assertStringIncludes(alert.text, 'Tier check: N/A');
});

Deno.test('build: a failed stripe_customers read says so, never "no account mapping"', () => {
  const e = event('customer.subscription.created', sub());
  const alert = buildLifecycleAlert(
    ['new_subscriber'],
    ctx(e, { accountEmail: null, accountUserId: null, accountReadError: 'connection reset' }),
  );
  assertStringIncludes(alert.subject, 'cus_1 (account mapping could not be read)');
  assertStringIncludes(alert.text, 'stripe_customers read failed: connection reset');
});

Deno.test('build: a failed subscription_cache read makes no tier claim (no false mismatch)', () => {
  const e = event('customer.subscription.created', sub());
  const alert = buildLifecycleAlert(['new_subscriber'], ctx(e, { stored: null, storedReadError: 'timeout' }));
  assert(!alert.subject.includes('Tier mismatch'), alert.subject);
  assertStringIncludes(alert.text, 'subscription_cache (read after the sync): could not be read (timeout)');
  assertStringIncludes(alert.text, 'Tier check: N/A: subscription_cache could not be read');
});

Deno.test('build: a failed payment names the attempt, the amount and the next retry', () => {
  const invoice = {
    id: 'in_1',
    customer_email: 'billing@b.c',
    amount_due: 399,
    currency: 'eur',
    attempt_count: 2,
    next_payment_attempt: 1_800_000_000,
    subscription: 'sub_1',
    lines: { data: [{ price: BASIC_MONTHLY }] },
  };
  const alert = buildLifecycleAlert(['payment_failed'], ctx(event('invoice.payment_failed', invoice)));
  assertEquals(alert.subject, '[CreativeWriter] Payment failed (attempt 2): a@b.c, basic monthly €3.99');
  assertStringIncludes(alert.text, 'Attempt: 2');
  assertStringIncludes(alert.text, 'Next retry: 2027-01-15');
  assertStringIncludes(alert.text, 'Tier check: N/A');
});

Deno.test('build: a failed payment without an account mapping falls back to the invoice email', () => {
  const invoice = { amount_due: 399, currency: 'eur', attempt_count: 4, next_payment_attempt: null };
  const alert = buildLifecycleAlert(['payment_failed'], ctx(event('invoice.payment_failed', invoice), { accountEmail: null }));
  assertStringIncludes(alert.subject, 'cus_1 (no account mapping)');
  assertStringIncludes(alert.text, 'Next retry: none');
  const withEmail = buildLifecycleAlert(
    ['payment_failed'],
    ctx(event('invoice.payment_failed', { ...invoice, customer_email: 'billing@b.c' }), { accountEmail: null }),
  );
  assertStringIncludes(withEmail.subject, 'billing@b.c (no account mapping');
});

Deno.test('build: a test-mode event links the test dashboard', () => {
  const e = { ...event('customer.subscription.created', sub()), livemode: false };
  assertStringIncludes(buildLifecycleAlert(['new_subscriber'], ctx(e)).text, 'dashboard.stripe.com/test/customers/cus_1');
});

Deno.test('formatMoney: minor units, zero-decimal currencies, and bad input', () => {
  assertEquals(formatMoney(3299, 'eur'), '€32.99');
  assertEquals(formatMoney(500, 'jpy'), '¥500');
  assertEquals(formatMoney(undefined, 'eur'), undefined);
});
