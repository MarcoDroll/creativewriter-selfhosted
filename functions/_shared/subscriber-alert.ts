/**
 * Subscriber lifecycle emails: who subscribed, cancelled, changed plan or failed a payment, and
 * whether Supabase stored the tier their Stripe subscription entitles them to.
 *
 * Pure: no I/O, no Stripe SDK, no env. `stripe/index.ts` classifies the verified webhook event,
 * reads the `subscription_cache` row back after `syncStripeData`, and hands both here; the result
 * goes out through `sendAlertEmail` (alert.ts), so delivery, the `ALERT_EMAIL_TO` switch and the
 * per-event dedup are the failure alerts' own. The configured-price tier lookup is injected
 * (`tierForPrice`) so this module never reads the price env vars itself.
 *
 * Renewals send nothing on purpose (one email per subscriber per month is noise); a failed renewal
 * is `payment_failed`. Every Stripe attempt at a failed invoice sends one (≤ 4 per invoice), by the
 * author's choice. See `docs/pricing-and-billing.md`, "Subscriber lifecycle emails".
 *
 * The types below are the slice of Stripe's payload this module reads (API 2025-02-24.acacia, where
 * `current_period_end` and `cancel_at_period_end` sit on the subscription and an invoice still
 * carries `subscription`), kept structural so the specs can build plain fixtures.
 */

export type LifecycleKind =
  | 'new_subscriber'
  | 'new_trial'
  | 'signup_abandoned'
  | 'trial_converted'
  | 'cancel_scheduled'
  | 'cancel_withdrawn'
  | 'plan_changed'
  | 'ended'
  | 'paused'
  | 'resumed'
  | 'payment_failed';

export interface PriceLike {
  id?: string;
  unit_amount?: number | null;
  currency?: string;
  recurring?: { interval?: string; interval_count?: number } | null;
}

interface ItemLike {
  price?: PriceLike | null;
  quantity?: number | null;
}

export interface SubscriptionLike {
  id: string;
  status: string;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  current_period_end?: number;
  trial_end?: number | null;
  ended_at?: number | null;
  cancellation_details?: { reason?: string | null; feedback?: string | null } | null;
  items?: { data?: ItemLike[] };
}

export interface InvoiceLike {
  id?: string;
  customer_email?: string | null;
  amount_due?: number;
  currency?: string;
  attempt_count?: number;
  next_payment_attempt?: number | null;
  subscription?: string | { id: string } | null;
  lines?: { data?: { price?: PriceLike | null }[] };
}

export interface LifecycleEvent {
  id: string;
  type: string;
  livemode?: boolean;
  data: {
    object: unknown;
    previous_attributes?: Record<string, unknown>;
  };
}

/** The `subscription_cache` row as `getSubscriptionCache` returns it (a subset of `SubscriptionData`). */
export interface StoredSubscription {
  status: string;
  tier?: string;
  plan?: string;
  priceId?: string;
  subscriptionId?: string;
  currentPeriodEnd?: number;
  cancelAtPeriodEnd?: boolean;
}

export type TierForPrice = (priceId: string | undefined) => string;

const ENTITLED_EVENT_STATUSES = new Set(['active', 'trialing']);

/** A stored subscription in one of these is still billing, so a second one beside it is a double charge. */
const LIVE_STORED_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid']);

/** Kinds that claim the author is entitled now, so the stored tier must back them. */
const TIER_CHECKED_KINDS = new Set<LifecycleKind>([
  'new_subscriber',
  'new_trial',
  'trial_converted',
  'plan_changed',
  'resumed',
  'cancel_withdrawn',
  'cancel_scheduled',
]);

const isIncomplete = (status: unknown): boolean =>
  typeof status === 'string' && status.startsWith('incomplete');

function priceIdsOf(items: unknown): string[] {
  const data = (items as { data?: ItemLike[] } | null | undefined)?.data;
  if (!Array.isArray(data)) return [];
  return data.map((item) => item?.price?.id).filter((id): id is string => typeof id === 'string').sort();
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Effective "this subscription is set to end": either Stripe flag counts. */
function isCancelling(cancelAtPeriodEnd: unknown, cancelAt: unknown): boolean {
  return cancelAtPeriodEnd === true || (cancelAt !== null && cancelAt !== undefined);
}

/**
 * Which lifecycle moments one verified Stripe event represents. Empty means no email.
 *
 * `previous_attributes` lists only the keys that changed, so the before-state is "the previous
 * value if it is listed, else the current one": what is compared is the effective state, never
 * the presence of a key. A renewal (only the period fields move) and a quantity change (items
 * listed, the same prices) both come out empty.
 */
export function classifyLifecycle(event: LifecycleEvent): LifecycleKind[] {
  const prev = event.data.previous_attributes ?? {};

  switch (event.type) {
    case 'customer.subscription.created': {
      const sub = event.data.object as SubscriptionLike;
      // incomplete*: the first payment has not settled (3DS/SCA). The `updated` that settles it
      // is the real signup moment.
      if (sub.status === 'active') return ['new_subscriber'];
      if (sub.status === 'trialing') return ['new_trial'];
      return [];
    }

    case 'customer.subscription.updated': {
      const sub = event.data.object as SubscriptionLike;
      const kinds: LifecycleKind[] = [];

      if ('status' in prev && prev.status !== sub.status) {
        if (prev.status === 'incomplete' && sub.status === 'active') kinds.push('new_subscriber');
        else if (prev.status === 'incomplete' && sub.status === 'trialing') kinds.push('new_trial');
        else if (prev.status === 'incomplete' && sub.status === 'incomplete_expired') {
          // Nothing else about an abandoned signup is worth reporting.
          return ['signup_abandoned'];
        } else if (prev.status === 'trialing' && sub.status === 'active') kinds.push('trial_converted');
      }

      if ('items' in prev) {
        const before = priceIdsOf(prev.items);
        const after = priceIdsOf(sub.items);
        if (before.length > 0 && !sameSet(before, after)) kinds.push('plan_changed');
      }

      const cancellingAfter = isCancelling(sub.cancel_at_period_end, sub.cancel_at);
      const cancellingBefore = isCancelling(
        'cancel_at_period_end' in prev ? prev.cancel_at_period_end : sub.cancel_at_period_end,
        'cancel_at' in prev ? prev.cancel_at : sub.cancel_at,
      );
      if (!cancellingBefore && cancellingAfter) kinds.push('cancel_scheduled');
      if (cancellingBefore && !cancellingAfter) kinds.push('cancel_withdrawn');

      return kinds;
    }

    case 'customer.subscription.deleted': {
      const sub = event.data.object as SubscriptionLike;
      const prior = 'status' in prev ? prev.status : sub.status;
      // A signup that never settled is not a subscriber leaving; `signup_abandoned` covered it.
      if (isIncomplete(sub.status) || isIncomplete(prior)) return [];
      return ['ended'];
    }

    case 'customer.subscription.paused':
      return ['paused'];
    case 'customer.subscription.resumed':
      return ['resumed'];
    case 'invoice.payment_failed':
      return ['payment_failed'];

    // checkout.session.completed duplicates `created`; invoice.paid is a routine renewal (or the
    // first invoice, which `created`/`updated` already reported).
    default:
      return [];
  }
}

export type TierVerdict = 'ok' | 'mismatch' | 'moved' | 'n/a';

export interface TierCheck {
  verdict: TierVerdict;
  reason?: string;
}

/** The price the subscription bills, from its first item (the one `syncStripeData` stores). */
export function firstPrice(sub: SubscriptionLike): PriceLike | undefined {
  return sub.items?.data?.[0]?.price ?? undefined;
}

/**
 * Does the `subscription_cache` row, read after the sync, back the subscription this event
 * describes?
 *
 * - `mismatch`: another live subscription won the pick (a possible double charge), the stored tier
 *   is `none`, or the event price's configured tier differs from the stored one.
 * - `moved`: the same subscription with a different stored price or status, or a stored one that
 *   grants nothing (this one has since ended). Stripe does not guarantee delivery order, and the
 *   row is synced from Stripe's live state, so a late event sees a newer row. Soft.
 * - `n/a`: the subscription is not active or trialing, or its price is not one of the four
 *   configured ones (the product-name fallback stands; only `none` is flagged, above).
 */
export function checkTier(
  sub: SubscriptionLike,
  stored: StoredSubscription | null,
  tierForPrice: TierForPrice,
): TierCheck {
  if (!ENTITLED_EVENT_STATUSES.has(sub.status)) {
    return { verdict: 'n/a', reason: `the subscription is ${sub.status}` };
  }
  if (!stored) {
    return { verdict: 'mismatch', reason: 'no subscription_cache row for this customer' };
  }
  if (stored.subscriptionId !== sub.id) {
    // The row is synced from Stripe's live list, so it is never older than the event. A stored
    // subscription that grants nothing means this one has since ended: a late event, not a fault.
    if (!stored.subscriptionId || !LIVE_STORED_STATUSES.has(stored.status)) {
      return {
        verdict: 'moved',
        reason: `Stripe now picks ${stored.subscriptionId ?? 'no subscription'} (${stored.status}) for this customer; ` +
          `${sub.id} has probably ended since this event`,
      };
    }
    return {
      verdict: 'mismatch',
      reason: `subscription_cache holds ${stored.subscriptionId} (${stored.status}), not ${sub.id}: ` +
        'another live subscription won the pick (possible double charge)',
    };
  }
  if (!stored.tier || stored.tier === 'none') {
    return { verdict: 'mismatch', reason: `stored tier is none for an ${sub.status} subscription` };
  }

  const eventPriceId = firstPrice(sub)?.id;
  const moved: string[] = [];
  if (stored.priceId !== eventPriceId) moved.push(`price ${stored.priceId ?? 'none'} (event: ${eventPriceId ?? 'none'})`);
  if (stored.status !== sub.status) moved.push(`status ${stored.status} (event: ${sub.status})`);
  if (moved.length > 0) {
    return {
      verdict: 'moved',
      reason: `stored ${moved.join(', ')}; a newer event was probably applied first`,
    };
  }

  const configured = tierForPrice(eventPriceId);
  if (configured === 'none') {
    return {
      verdict: 'n/a',
      reason: `price ${eventPriceId ?? 'none'} is not a configured price; the product-name fallback gave ${stored.tier}`,
    };
  }
  if (configured !== stored.tier) {
    return {
      verdict: 'mismatch',
      reason: `price ${eventPriceId} is configured as ${configured}, but ${stored.tier} is stored`,
    };
  }
  return { verdict: 'ok', reason: `stored tier ${stored.tier} matches the price` };
}

export interface LifecycleContext {
  event: LifecycleEvent;
  customerId: string;
  /** `stripe_customers.email`; null when there is no row or it could not be read. */
  accountEmail: string | null;
  accountUserId: string | null;
  /** Set when the `stripe_customers` read failed, so "no row" is never claimed for it. */
  accountReadError?: string;
  /** `subscription_cache`, read back after the sync. */
  stored: StoredSubscription | null;
  /** Set when that read failed: the tier check then makes no claim rather than a false mismatch. */
  storedReadError?: string;
  tierForPrice: TierForPrice;
}

export interface LifecycleAlert {
  eventName: string;
  subject: string;
  text: string;
}

const TITLES: Record<LifecycleKind, string> = {
  new_subscriber: 'New subscriber',
  new_trial: 'New trial',
  signup_abandoned: 'Signup abandoned',
  trial_converted: 'Trial converted',
  cancel_scheduled: 'Cancellation scheduled',
  cancel_withdrawn: 'Cancellation withdrawn',
  plan_changed: 'Plan changed',
  ended: 'Subscription ended',
  paused: 'Subscription paused',
  resumed: 'Subscription resumed',
  payment_failed: 'Payment failed',
};

/** Minor units → "€32.99", honouring zero-decimal currencies. Never throws. */
export function formatMoney(amount: number | null | undefined, currency: string | undefined): string | undefined {
  if (typeof amount !== 'number' || !currency) return undefined;
  try {
    const format = new Intl.NumberFormat('en', { style: 'currency', currency: currency.toUpperCase() });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    return format.format(amount / 10 ** digits);
  } catch {
    return `${amount} ${currency}`;
  }
}

function cycleOf(price: PriceLike | undefined): string | undefined {
  const interval = price?.recurring?.interval;
  const count = price?.recurring?.interval_count ?? 1;
  if (!interval) return undefined;
  if (count !== 1) return `every ${count} ${interval}s`;
  return interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : `${interval}ly`;
}

/** "basic yearly €32.99", from what the event itself carries. */
function planLabel(price: PriceLike | undefined, tierForPrice: TierForPrice, fallbackTier?: string, amountOverride?: string): string {
  const configured = tierForPrice(price?.id);
  const tier = configured !== 'none' ? configured : (fallbackTier && fallbackTier !== 'none' ? fallbackTier : 'unconfigured price');
  return [tier, cycleOf(price), amountOverride ?? formatMoney(price?.unit_amount, price?.currency)]
    .filter(Boolean)
    .join(' ');
}

const day = (epochSeconds: number | null | undefined): string | undefined =>
  typeof epochSeconds === 'number' && epochSeconds > 0
    ? new Date(epochSeconds * 1000).toISOString().slice(0, 10)
    : undefined;

function storedLines(stored: StoredSubscription | null, readError?: string): string[] {
  if (readError) return [`Supabase subscription_cache (read after the sync): could not be read (${readError})`];
  if (!stored) return ['Supabase subscription_cache (read after the sync): no row'];
  return [
    'Supabase subscription_cache (read after the sync):',
    `  tier: ${stored.tier ?? 'none'}`,
    `  plan: ${stored.plan ?? '-'}`,
    `  status: ${stored.status}`,
    `  subscription: ${stored.subscriptionId ?? '-'}`,
    `  price: ${stored.priceId ?? '-'}`,
    `  period end: ${day(stored.currentPeriodEnd) ?? '-'}`,
    `  cancel at period end: ${stored.cancelAtPeriodEnd ? 'yes' : 'no'}`,
  ];
}

/**
 * One email for one event, whatever number of kinds it carries. The subject names who and what
 * plan; a tier mismatch leads both the subject and the body.
 */
export function buildLifecycleAlert(kinds: LifecycleKind[], ctx: LifecycleContext): LifecycleAlert {
  const { event, customerId, stored, tierForPrice } = ctx;
  const isInvoice = event.type.startsWith('invoice.');
  const invoice = isInvoice ? event.data.object as InvoiceLike : undefined;
  const sub = isInvoice ? undefined : event.data.object as SubscriptionLike;
  const prev = event.data.previous_attributes ?? {};

  const fallbackEmail = invoice?.customer_email ?? undefined;
  const who = ctx.accountEmail
    ?? `${fallbackEmail ?? customerId} (${ctx.accountReadError ? 'account mapping could not be read' : 'no account mapping'})`;

  const price = sub ? firstPrice(sub) : invoice?.lines?.data?.[0]?.price ?? undefined;
  const invoiceAmount = invoice ? formatMoney(invoice.amount_due, invoice.currency) : undefined;
  const plan = planLabel(price, tierForPrice, stored?.tier, invoiceAmount);

  const check: TierCheck = !sub || !kinds.some((kind) => TIER_CHECKED_KINDS.has(kind))
    ? { verdict: 'n/a', reason: 'no tier claim for this event; the stored state is shown as is' }
    : ctx.storedReadError
    ? { verdict: 'n/a', reason: 'subscription_cache could not be read, so nothing was checked' }
    : checkTier(sub, stored, tierForPrice);

  let what = kinds.map((kind) => TITLES[kind]).join(' + ');
  if (invoice && kinds.includes('payment_failed')) {
    what = `${what} (attempt ${invoice.attempt_count ?? '?'})`;
  }
  const subjectPrefix = check.verdict === 'mismatch' ? '⚠️ Tier mismatch: ' : '';
  const subject = `${subjectPrefix}[CreativeWriter] ${what}: ${who}, ${plan}`;

  const body: string[] = [];
  if (check.verdict === 'mismatch') {
    body.push(`⚠️ TIER MISMATCH: ${check.reason}`, '');
  }
  body.push(`What: ${what}`);
  body.push(`Who: ${who}${ctx.accountUserId ? ` (user ${ctx.accountUserId})` : ''}`);
  body.push(`Stripe customer: ${customerId}`);

  if (sub) {
    body.push(`Subscription: ${sub.id} (${sub.status})`);
    body.push(`Price: ${plan}${price?.id ? ` (${price.id})` : ''}`);
    if (kinds.includes('plan_changed')) {
      const oldPrice = (prev.items as { data?: ItemLike[] } | undefined)?.data?.[0]?.price ?? undefined;
      body.push(`Plan change: ${planLabel(oldPrice, tierForPrice)} → ${plan}`);
    }
    if (kinds.includes('new_trial') && sub.trial_end) body.push(`Trial ends: ${day(sub.trial_end)}`);
    if (kinds.includes('cancel_scheduled')) {
      body.push(`Ends on: ${day(sub.cancel_at ?? sub.current_period_end) ?? 'unknown'}`);
    }
    if (kinds.includes('ended')) {
      const prior = typeof prev.status === 'string' ? prev.status : undefined;
      body.push(`Status: ${sub.status}${prior ? ` (was ${prior})` : ''}`);
      if (sub.ended_at) body.push(`Ended at: ${day(sub.ended_at)}`);
      if (sub.cancellation_details?.reason) body.push(`Reason: ${sub.cancellation_details.reason}`);
      if (sub.cancellation_details?.feedback) body.push(`Feedback: ${sub.cancellation_details.feedback}`);
    }
  }

  if (invoice) {
    const subscriptionId = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id;
    if (subscriptionId) body.push(`Subscription: ${subscriptionId}`);
    if (invoice.id) body.push(`Invoice: ${invoice.id}`);
    body.push(`Amount due: ${invoiceAmount ?? '-'}`);
    body.push(`Attempt: ${invoice.attempt_count ?? '?'}`);
    body.push(`Next retry: ${day(invoice.next_payment_attempt) ?? 'none (Stripe has stopped retrying this invoice)'}`);
  }

  body.push('');
  if (ctx.accountReadError) body.push(`stripe_customers read failed: ${ctx.accountReadError}`);
  body.push(...storedLines(stored, ctx.storedReadError));
  body.push(`Tier check: ${check.verdict.toUpperCase()}${check.reason ? `: ${check.reason}` : ''}`);
  body.push('');
  body.push(`Stripe event: ${event.id} (${event.type})`);
  body.push(`Dashboard: https://dashboard.stripe.com/${event.livemode === false ? 'test/' : ''}customers/${customerId}`);

  return {
    eventName: `subscriber.${kinds[0]}`,
    subject,
    text: body.join('\n'),
  };
}
