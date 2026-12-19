import Stripe from 'npm:stripe@17';
import { SignJWT } from 'npm:jose@6';
import { corsHeaders, handleCorsPreflightIfNeeded, jsonResponse } from '../_shared/cors.ts';
import { rateLimitResponse } from '../_shared/rate-limit.ts';
import { logAuditEvent } from '../_shared/audit.ts';
import { sendAlertEmail } from '../_shared/alert.ts';
import { buildLifecycleAlert, classifyLifecycle, type LifecycleEvent } from '../_shared/subscriber-alert.ts';
import { getAdminClient } from '../_shared/supabase-admin.ts';
import { extractAuthFromRequest } from '../_shared/auth.ts';
import {
  getStripe,
  getLicenseSigningKey,
  getOrCreateCustomer,
  syncStripeData,
  validateJwtAndGetSubscription,
  getConfiguredPriceIds,
  getCustomerIdByEmail,
  getCustomerIdByUserId,
  getCustomerIdByStripeId,
  getSubscriptionCache,
  getTierFromPriceId,
  readSubscriptionCache,
  saveCustomerMapping,
  decideCustomerMapping,
  canOpenBillingPortal,
  pickSubscription,
  requireEnv,
  resolveExistingCustomer,
  defaultCustomerLookups,
  forCustomerSession,
  customersOwnedByOtherUsers,
  configuredCwPriceIds,
  eventItemRefs,
  getCwCatalog,
  shouldSkipAsForeignProduct,
} from '../_shared/stripe-helpers.ts';
import type {
  CustomerSessionResponse,
  ErrorResponse,
  PortalResponse,
  PriceInfo,
  PricesResponse,
  SubscriptionTier,
  VerifyResponse,
} from '../_shared/types.ts';

// --- Validation helpers ---

/** Validate a redirect URL uses http/https protocol. Returns error string or null. */
function validateRedirectUrl(value: string, field: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return `${field} must use http or https`;
    }
  } catch {
    return `${field} must be a valid URL`;
  }
  return null;
}

// --- Webhook helpers ---

/**
 * Ensure a `stripe_customers` mapping row exists for `customerId` before the
 * webhook tries to write `subscription_cache` (which has a FK on it).
 *
 * Returns 'mapped' when the mapping is in place, 'orphan' when no mapping could
 * be established (no email, no matching auth user, or the auth user was deleted),
 * 'superseded' when the customer belongs to a user who is already entitled
 * through a different customer (decideCustomerMapping), and 'deleted' when the
 * Stripe customer itself no longer exists. In every non-mapped case the caller
 * skips syncStripeData and returns 200, so Stripe doesn't retry forever on
 * something we cannot resolve automatically.
 */
type MappingOutcome =
  | { kind: 'mapped' }
  | { kind: 'orphan' }
  | { kind: 'deleted' }
  | { kind: 'superseded'; userId: string; currentCustomerId: string };

async function ensureCustomerMapping(
  stripe: Stripe,
  event: Stripe.Event,
  customerId: string,
): Promise<MappingOutcome> {
  const existing = await getCustomerIdByStripeId(customerId);
  if (existing) return { kind: 'mapped' };
  const isCheckout = event.type === 'checkout.session.completed';

  // Fast path: checkout.session.completed carries client_reference_id, the
  // Supabase user_id we set on the Pricing Table embed. Prefer this over the
  // email-fallback path because the user_id is authoritative, while the email
  // could match the wrong user if the Stripe customer was reused with a
  // different Supabase account.
  let userIdFromSession: string | null = null;
  let emailFromSession: string | null = null;
  if (isCheckout) {
    const session = event.data.object as Stripe.Checkout.Session;
    userIdFromSession = session.client_reference_id || null;
    emailFromSession = session.customer_details?.email || session.customer_email || null;
    if (userIdFromSession && emailFromSession) {
      return await mapOutcome(saveCustomerMapping(userIdFromSession, emailFromSession, customerId));
    }
  }

  // Fallback: subscription/invoice events arriving before checkout.completed,
  // a checkout.session that didn't carry one of {client_reference_id, email},
  // or a legacy session without client_reference_id. Retrieve the Stripe
  // customer to recover the email; resolve user_id from the session if we
  // already have it, otherwise look it up by email.
  let customerEmail: string | null = emailFromSession;
  if (!customerEmail) {
    try {
      const customer = await stripe.customers.retrieve(customerId);
      // A deleted customer has nothing left to entitle. delete-account deletes
      // customers right after cancelling them, so their webhooks land here; an
      // orphan alert for each would be noise (hosted#698).
      if ('deleted' in customer && customer.deleted) return { kind: 'deleted' };
      customerEmail = (customer as Stripe.Customer).email;
    } catch (err) {
      console.warn(JSON.stringify({
        level: 'warn',
        reason: 'orphan_customer_retrieve_failed',
        customerId,
        error: err instanceof Error ? err.message : String(err),
      }));
      return { kind: 'orphan' };
    }
  }

  if (!customerEmail) {
    console.warn(JSON.stringify({ level: 'warn', reason: 'orphan_no_email', customerId }));
    return { kind: 'orphan' };
  }

  let userId: string | null = userIdFromSession;
  if (!userId) {
    const { data, error } = await getAdminClient()
      .rpc('get_user_id_by_email', { p_email: customerEmail });
    if (error) {
      console.error(JSON.stringify({
        level: 'error',
        reason: 'get_user_id_by_email_failed',
        customerId,
        email: customerEmail,
        error: error.message,
      }));
      return { kind: 'orphan' };
    }
    userId = data || null;
  }

  if (!userId) {
    console.warn(JSON.stringify({
      level: 'warn',
      reason: 'orphan_no_user',
      customerId,
      email: customerEmail,
    }));
    return { kind: 'orphan' };
  }

  // The user may already be mapped to another customer of theirs — an older one
  // still sending dunning retries, or a newer one from a re-purchase. Moving the
  // mapping to this one is only safe when the current one entitles nothing.
  // A checkout always maps, so it skips both reads.
  const currentCustomerId = isCheckout ? null : await getCustomerIdByUserId(userId);
  const currentStatus = currentCustomerId && currentCustomerId !== customerId
    ? (await getSubscriptionCache(currentCustomerId))?.status
    : undefined;
  const result = decideCustomerMapping({
    isCheckout,
    incomingCustomerId: customerId,
    currentCustomerId,
    currentStatus,
  });
  if (result.decision === 'superseded') {
    if (currentStatus === undefined) {
      // Kept only because the current customer has no cache row to judge by.
      console.warn(JSON.stringify({
        level: 'warn',
        reason: 'superseded_current_uncached',
        customerId,
        currentCustomerId: result.currentCustomerId,
      }));
    }
    return { kind: 'superseded', userId, currentCustomerId: result.currentCustomerId };
  }

  return await mapOutcome(saveCustomerMapping(userId, customerEmail, customerId));
}

async function mapOutcome(saved: Promise<boolean>): Promise<MappingOutcome> {
  return (await saved) ? { kind: 'mapped' } : { kind: 'orphan' };
}

// --- Route handlers ---

/** The webhook's `stripe_customers` read: its row, or why there is none to show. */
interface AccountRead {
  row: { user_id: string | null; email: string | null } | null;
  error?: string;
}

/**
 * Email the operator about a subscriber lifecycle moment (subscriber-alert.ts), with what
 * `subscription_cache` holds now that the sync has run. One single-row read, only for an event
 * that classifies; a no-op until `RESEND_API_KEY` and `ALERT_EMAIL_TO` are set.
 */
async function sendLifecycleAlert(
  event: Stripe.Event,
  customerId: string,
  account: AccountRead,
): Promise<void> {
  const lifecycleEvent = event as unknown as LifecycleEvent;
  const kinds = classifyLifecycle(lifecycleEvent);
  if (kinds.length === 0) return;

  // A failed read is passed on as such: "no row" would read as a tier mismatch or a lost account.
  const stored = await readSubscriptionCache(customerId);
  const alert = buildLifecycleAlert(kinds, {
    event: lifecycleEvent,
    customerId,
    accountEmail: account.row?.email ?? null,
    accountUserId: account.row?.user_id ?? null,
    accountReadError: account.error,
    stored: stored.data,
    storedReadError: stored.error,
    tierForPrice: getTierFromPriceId,
  });
  sendAlertEmail(alert.eventName, {
    stripe_event_id: event.id,
    stripe_customer_id: customerId,
  }, { subject: alert.subject, text: alert.text });
}

async function handleWebhook(request: Request): Promise<Response> {
  // Self-hosted instances do not process Stripe webhooks. Premium unlock on
  // self-hosted is license-key only (see /stripe/license-key on the hosted
  // instance). Returning 410 short-circuits both forged events and stale
  // configurations that still point a webhook at this endpoint.
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return new Response(
      JSON.stringify({ error: 'Stripe webhooks are not supported on self-hosted; use the license-key flow at creativewriter.dev' }),
      { status: 410, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const body = await request.text();
  const signature = request.headers.get('Stripe-Signature');

  if (!signature) {
    return new Response('Missing signature', { status: 400 });
  }

  const stripe = getStripe();
  if (!stripe) {
    return new Response(JSON.stringify({ error: 'Stripe not configured' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  let event: Stripe.Event;

  try {
    event = await stripe.webhooks.constructEventAsync(
      body,
      signature,
      requireEnv('STRIPE_WEBHOOK_SECRET'),
      undefined,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err);
    return new Response('Invalid signature', { status: 400 });
  }

  const subscriptionEvents = [
    'checkout.session.completed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'customer.subscription.paused',
    'customer.subscription.resumed',
    'invoice.paid',
    'invoice.payment_failed',
  ];

  if (subscriptionEvents.includes(event.type)) {
    const obj = event.data.object as Stripe.Subscription | Stripe.Invoice | Stripe.Checkout.Session;
    const customerId = typeof obj.customer === 'string'
      ? obj.customer
      : obj.customer?.id;

    if (customerId) {
      // Another product's billing on a customer no account maps — typically one delete-account
      // kept because it still bills something else. Not ours, so not an orphan alert.
      const foreignProduct = await shouldSkipAsForeignProduct({
        refs: eventItemRefs(event),
        configuredPriceIds: configuredCwPriceIds(),
        // Not getCustomerIdByStripeId: it reads a DB error as "no mapping", which here would drop
        // a mapped customer's legacy-price event. An unreadable mapping counts as mapped.
        isMapped: async () => {
          const { data, error } = await getAdminClient()
            .from('stripe_customers')
            .select('stripe_customer_id')
            .eq('stripe_customer_id', customerId)
            .maybeSingle();
          return Boolean(error) || data !== null;
        },
        loadCatalog: () => getCwCatalog(stripe),
      });
      if (foreignProduct) {
        // Audited for the record, deliberately not in ALERT_EVENT_TYPES.
        logAuditEvent('webhook.foreign_product_skipped', {
          stripe_event_id: event.id,
          stripe_customer_id: customerId,
          stripe_event_type: event.type,
        }, { request });
        return new Response(JSON.stringify({ received: true, skipped: 'foreign_product' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Self-heal mapping before syncing so the FK on subscription_cache holds.
      // If we cannot establish a mapping (no email, no matching user, deleted
      // account), skip the sync and return 200 — there is no way the cache
      // write can succeed and we don't want infinite Stripe retries. The
      // reconcile-stripe-orphans.ts script catches these.
      const mapping = await ensureCustomerMapping(stripe, event, customerId);
      if (mapping.kind === 'orphan') {
        logAuditEvent('webhook.orphan_skipped', {
          stripe_event_id: event.id,
          stripe_customer_id: customerId,
          stripe_event_type: event.type,
        }, { request });
        return new Response(JSON.stringify({ received: true, skipped: 'orphan' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (mapping.kind === 'deleted') {
        // Audited for the record, deliberately not in ALERT_EVENT_TYPES.
        logAuditEvent('webhook.deleted_customer_skipped', {
          stripe_event_id: event.id,
          stripe_customer_id: customerId,
          stripe_event_type: event.type,
        }, { request });
        return new Response(JSON.stringify({ received: true, skipped: 'deleted_customer' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (mapping.kind === 'superseded') {
        // A second customer billing the same entitled user — the double-charge
        // signature of public#65. Not something to reconcile onto the user; it
        // alerts so the operator can cancel the duplicate in Stripe.
        logAuditEvent('webhook.superseded_customer_skipped', {
          stripe_event_id: event.id,
          stripe_customer_id: customerId,
          stripe_event_type: event.type,
          current_stripe_customer_id: mapping.currentCustomerId,
        }, { userId: mapping.userId, request });
        return new Response(JSON.stringify({ received: true, skipped: 'superseded' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Sync subscription data — must succeed for webhook to return 200
      try {
        console.log(`Processing ${event.type} for customer ${customerId}`);
        await syncStripeData(stripe, customerId);
      } catch (err) {
        // Log structured error for Supabase Edge Function logs
        console.error(JSON.stringify({
          level: 'error',
          handler: 'webhook',
          event_type: event.type,
          event_id: event.id,
          customer_id: customerId,
          error: err instanceof Error ? err.message : String(err),
        }));

        // Audit the failure for queryable history
        logAuditEvent('webhook.processing_failed', {
          stripe_event_id: event.id,
          stripe_customer_id: customerId,
          stripe_event_type: event.type,
          error: err instanceof Error ? err.message : String(err),
        }, { request });

        // Return 500 so Stripe retries the webhook
        return new Response(JSON.stringify({ error: 'Webhook processing failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Audit logging — best effort, must not cause a 500/retry
      // The account is read once, for every event that gets this far: the audit's
      // user id and the lifecycle email's who.
      let account: AccountRead = { row: null, error: 'not read' };
      try {
        const { data: customerRow, error: customerError } = await getAdminClient()
          .from('stripe_customers')
          .select('user_id, email')
          .eq('stripe_customer_id', customerId)
          .maybeSingle();
        account = customerError ? { row: null, error: customerError.message } : { row: customerRow ?? null };
      } catch (readErr) {
        account = { row: null, error: readErr instanceof Error ? readErr.message : String(readErr) };
      }

      try {
        const auditTypeMap: Record<string, string> = {
          'checkout.session.completed': 'checkout.completed',
          'customer.subscription.created': 'subscription.created',
          'customer.subscription.updated': 'subscription.updated',
          'customer.subscription.deleted': 'subscription.cancelled',
          'customer.subscription.paused': 'subscription.paused',
          'customer.subscription.resumed': 'subscription.resumed',
          'invoice.paid': 'payment.succeeded',
          'invoice.payment_failed': 'payment.failed',
        };

        const auditType = auditTypeMap[event.type];
        if (auditType) {
          logAuditEvent(auditType, {
            stripe_event_id: event.id,
            stripe_customer_id: customerId,
            stripe_event_type: event.type,
          }, {
            userId: account.row?.user_id || null,
            request,
          });
        }
      } catch (auditErr) {
        console.error('Non-critical: webhook audit logging failed:', auditErr);
      }

      // Subscriber lifecycle email — best effort like the audit, never a 500/retry.
      // Deliberately below every early return above: foreign_product and
      // deleted_customer are not our subscribers, and orphan and superseded
      // already alert. Do not move it up "to cover" them.
      try {
        await sendLifecycleAlert(event, customerId, account);
      } catch (alertErr) {
        console.error('Non-critical: subscriber lifecycle alert failed:', alertErr);
      }
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function handleVerify(
  request: Request,
  headers: Record<string, string>,
): Promise<Response> {
  const validation = await validateJwtAndGetSubscription(request, headers);
  if (validation instanceof Response) return validation;

  const { valid, tier, subData } = validation;

  // Observability: one structured line per verify so support can answer
  // "what tier is this user live?" by grepping function logs for the user's
  // id/email (see the argash tier-check that logs couldn't answer). Uses
  // console.log (ephemeral function logs), NOT logAuditEvent — verify is
  // high-frequency and must not bloat the persisted audit_log table.
  console.log(JSON.stringify({
    event: 'verify.tier',
    userId: validation.userId,
    email: validation.email,
    tier: tier || 'none',
    status: subData?.status || 'none',
    plan: subData?.plan,
  }));

  return jsonResponse<VerifyResponse>(
    {
      active: valid,
      status: subData?.status || 'none',
      tier: tier || 'none',
      expiresAt: subData ? subData.currentPeriodEnd * 1000 : undefined,
      cancelAtPeriodEnd: subData?.cancelAtPeriodEnd,
      plan: subData?.plan,
      trialEnd: subData?.trialEnd ? subData.trialEnd * 1000 : undefined,
    },
    200,
    headers,
  );
}

async function handleDirectPortalSession(
  request: Request,
  headers: Record<string, string>,
): Promise<Response> {
  // Self-hosted has no Stripe customer; the Billing Portal is hosted-only.
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return jsonResponse<ErrorResponse>(
      { error: 'Billing portal is not available on self-hosted; manage your subscription at creativewriter.dev' },
      410,
      headers,
    );
  }

  const url = new URL(request.url);
  const returnUrlParam = url.searchParams.get('returnUrl');
  if (returnUrlParam) {
    const urlError = validateRedirectUrl(returnUrlParam, 'returnUrl');
    if (urlError) {
      return jsonResponse<ErrorResponse>({ error: urlError }, 400, headers);
    }
  }
  const returnUrl = returnUrlParam || requireEnv('SUCCESS_URL');

  const authResult = await extractAuthFromRequest(request, headers);
  if (authResult instanceof Response) return authResult;

  const { userId, email } = authResult;

  try {
    const stripe = getStripe();
    if (!stripe) {
      return jsonResponse<ErrorResponse>({ error: 'Stripe not configured' }, 503, headers);
    }
    const customerId = await getOrCreateCustomer(stripe, email, userId);
    const subData = await syncStripeData(stripe, customerId);

    if (!canOpenBillingPortal(subData.status)) {
      return jsonResponse<ErrorResponse>(
        { error: 'Subscription not active' },
        403,
        headers,
      );
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });

    console.log(`[DirectPortalSession] Created session for ${email}`);
    return jsonResponse<PortalResponse>({ url: session.url }, 200, headers);
  } catch (error) {
    console.error('[DirectPortalSession] Stripe API error:', error);
    return jsonResponse<ErrorResponse>(
      { error: 'Failed to create portal session. Please try again.' },
      500,
      headers,
    );
  }
}

async function handlePortal(
  request: Request,
  headers: Record<string, string>,
): Promise<Response> {
  // Self-hosted has no Stripe customer; the Billing Portal is hosted-only.
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return jsonResponse<ErrorResponse>(
      { error: 'Billing portal is not available on self-hosted; manage your subscription at creativewriter.dev' },
      410,
      headers,
    );
  }

  const url = new URL(request.url);
  const returnUrlParam = url.searchParams.get('returnUrl');
  if (returnUrlParam) {
    const urlError = validateRedirectUrl(returnUrlParam, 'returnUrl');
    if (urlError) {
      return jsonResponse<ErrorResponse>({ error: urlError }, 400, headers);
    }
  }
  const returnUrl = returnUrlParam || requireEnv('SUCCESS_URL').replace('?subscription=success', '');

  const authResult = await extractAuthFromRequest(request, headers);
  if (authResult instanceof Response) return authResult;

  const { userId, email } = authResult;
  const stripe = getStripe();
  if (!stripe) {
    return jsonResponse<ErrorResponse>({ error: 'Stripe not configured' }, 503, headers);
  }

  let customerId = await getCustomerIdByUserId(userId);
  if (!customerId) customerId = await getCustomerIdByEmail(email);

  if (!customerId) {
    const existing = await stripe.customers.list({ email, limit: 1 });
    if (existing.data.length > 0) {
      customerId = existing.data[0].id;
      try {
        await saveCustomerMapping(userId, email, customerId);
      } catch (err) {
        console.error('[Portal] Non-critical: failed to cache customer mapping:', err);
      }
    } else {
      return jsonResponse<ErrorResponse>(
        { error: 'No subscription found. Please subscribe first.' },
        404,
        headers,
      );
    }
  }

  // Gracefully degrade if cache save fails — portal still works with Stripe API data
  let subData;
  try {
    subData = await syncStripeData(stripe, customerId);
  } catch (err) {
    console.error('[Portal] Non-critical: cache save failed, fetching from Stripe:', err);
    const subs = await stripe.subscriptions.list({ customer: customerId, limit: 10, status: 'all' });
    const sub = pickSubscription(subs.data);
    subData = sub ? { status: sub.status } : { status: 'none' as const };
  }
  if (!canOpenBillingPortal(subData.status)) {
    return jsonResponse<ErrorResponse>(
      { error: 'Your subscription is not active.' },
      403,
      headers,
    );
  }

  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });

  console.log(`[Portal] Created session for ${email}`);
  return jsonResponse<PortalResponse>({ url: session.url }, 200, headers);
}

/**
 * A Pricing Table customer session for the author's EXISTING Stripe customer, so a re-subscriber's
 * checkout reuses it instead of creating a second one (hosted#702). Lookup only: an author with no
 * customer gets `clientSecret: null`, and checkout creates the customer as it always has. It never
 * writes, and never borrows another account's customer (`forCustomerSession`).
 *
 * A secret is returned for an entitled author too. Refusing it would send their checkout to a
 * NEW customer, the duplicate this exists to prevent; the app hides the table from subscribers,
 * and Stripe's "Limit customers to 1 subscription" refuses a second subscription anyway.
 */
async function handleCustomerSession(
  request: Request,
  headers: Record<string, string>,
): Promise<Response> {
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return jsonResponse<ErrorResponse>(
      { error: 'Checkout is not available on self-hosted; subscribe at creativewriter.dev' },
      410,
      headers,
    );
  }

  const authResult = await extractAuthFromRequest(request, headers);
  if (authResult instanceof Response) return authResult;

  const { userId, email } = authResult;
  const stripe = getStripe();
  if (!stripe) {
    return jsonResponse<ErrorResponse>({ error: 'Stripe not configured' }, 503, headers);
  }

  // Ownership by another account's mapping OR its webhook history: after an email moved between
  // accounts, the old account's superseded customer has no mapping row but is still theirs.
  const lookups = forCustomerSession(
    defaultCustomerLookups(stripe),
    (ids) => customersOwnedByOtherUsers(getAdminClient(), userId, ids),
  );
  const customerId = await resolveExistingCustomer(userId, email, lookups);
  if (!customerId) {
    return jsonResponse<CustomerSessionResponse>({ clientSecret: null }, 200, headers);
  }

  let session: Stripe.CustomerSession;
  try {
    session = await stripe.customerSessions.create({
      customer: customerId,
      components: { pricing_table: { enabled: true } },
    });
  } catch (err) {
    // A mapping can outlive its customer (deleted in the dashboard or by delete-account). That
    // author checks out as a new customer, which is what they would get without a session.
    if (err instanceof Stripe.errors.StripeInvalidRequestError && err.code === 'resource_missing') {
      console.warn(`[CustomerSession] mapped customer ${customerId} no longer exists in Stripe`);
      return jsonResponse<CustomerSessionResponse>({ clientSecret: null }, 200, headers);
    }
    throw err;
  }
  return jsonResponse<CustomerSessionResponse>(
    { clientSecret: session.client_secret, expiresAt: session.expires_at * 1000 },
    200,
    headers,
  );
}

async function handleLicenseKey(
  request: Request,
  headers: Record<string, string>,
): Promise<Response> {
  // Only available on hosted (not self-hosted)
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return jsonResponse<ErrorResponse>({ error: 'License key generation is only available on the hosted instance' }, 403, headers);
  }

  const validation = await validateJwtAndGetSubscription(request, headers);
  if (validation instanceof Response) return validation;
  // Block trial statuses: a license key is a 1-year premium grant, so it must
  // require a genuinely paid subscription. `app_trial` is our signup-date trial;
  // `trialing` is a Stripe free trial. The latter is unreachable today (checkout
  // sets no trial_period_days) but blocking it now pre-empts card-free 1-year
  // license minting if a Stripe free trial is ever enabled. `past_due` is blocked
  // for the same reason: it keeps hosted access while Stripe retries a declined
  // card (public#65), but a year of self-hosted Premium needs the payment to land.
  const status = validation.subData?.status;
  const unpaidStatus = status === 'app_trial' || status === 'trialing' || status === 'past_due';
  if (!validation.valid || unpaidStatus) {
    return jsonResponse<ErrorResponse>({ error: 'Active subscription required to generate a license key' }, 403, headers);
  }

  // Presence-check first so an absent key still yields the informative 503.
  // getLicenseSigningKey() returns null for BOTH absent and malformed, so we
  // keep the bare env check to distinguish "not configured" from "misconfigured".
  if (!Deno.env.get('LICENSE_SIGNING_KEY')) {
    return jsonResponse<ErrorResponse>({ error: 'License signing key not configured' }, 503, headers);
  }

  try {
    const privateKey = await getLicenseSigningKey();
    if (!privateKey) {
      // Present but malformed JSON/JWK (error already logged in loadLicenseSigningKey).
      return jsonResponse<ErrorResponse>({ error: 'Failed to generate license key' }, 500, headers);
    }

    const now = Math.floor(Date.now() / 1000);
    const oneYear = 365 * 86400;
    const expiresAt = now + oneYear;

    // All self-hosted license keys grant premium tier, regardless of the
    // subscriber's hosted tier. This is intentional: self-hosted users bring
    // their own API keys and infrastructure, so the license unlocks all
    // features except Included AI (which is hosted-only).
    const licenseKey = await new SignJWT({
      tier: 'premium',
      email: validation.email,
    })
      .setProtectedHeader({ alg: 'EdDSA' })
      .setIssuer('creativewriter')
      .setSubject('license')
      .setAudience('creativewriter-selfhosted')
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(privateKey);

    logAuditEvent('license_key.generated', {
      email: validation.email,
      tier: 'premium',
      expires_at: expiresAt * 1000,
    }, { request });

    return jsonResponse(
      { licenseKey, expiresAt: expiresAt * 1000, tier: 'premium' as SubscriptionTier },
      200,
      headers,
    );
  } catch (error) {
    console.error('[LicenseKey] Signing failed:', error);
    return jsonResponse<ErrorResponse>({ error: 'Failed to generate license key' }, 500, headers);
  }
}

/**
 * Public (unauthenticated) prices endpoint. Returns the amounts for the
 * configured Stripe prices so the logged-out welcome page can show real
 * numbers. Degrades to `{ prices: [] }` on self-hosted, when Stripe isn't
 * configured, or when no price IDs are set — never throws.
 */
async function handlePrices(headers: Record<string, string>): Promise<Response> {
  const pricesHeaders = { ...headers, 'Cache-Control': 'public, max-age=600' };

  if (Deno.env.get('SELF_HOSTED') === 'true') {
    return jsonResponse<PricesResponse>({ prices: [] }, 200, pricesHeaders);
  }

  // getStripe() throws on a misconfigured hosted instance (no STRIPE_API_KEY);
  // treat that like "unconfigured" and degrade to an empty list rather than 500.
  let stripe: ReturnType<typeof getStripe>;
  try {
    stripe = getStripe();
  } catch {
    stripe = null;
  }
  if (!stripe) {
    return jsonResponse<PricesResponse>({ prices: [] }, 200, pricesHeaders);
  }

  // Serve fresh in-isolate cache without hitting Stripe.
  if (pricesCache && Date.now() - pricesCache.at < PRICES_TTL_MS) {
    return jsonResponse<PricesResponse>({ prices: pricesCache.prices }, 200, pricesHeaders);
  }

  // Cold miss: de-dupe concurrent refills so a burst of requests in the
  // sub-second refill window hits Stripe once (up to 4 calls), not N×4.
  if (!pricesInFlight) {
    pricesInFlight = fetchPricesFromStripe(stripe)
      .then((prices) => {
        pricesCache = { prices, at: Date.now() };
        return prices;
      })
      .finally(() => {
        pricesInFlight = null;
      });
  }

  const prices = await pricesInFlight;
  return jsonResponse<PricesResponse>({ prices }, 200, pricesHeaders);
}

/**
 * Retrieve amounts for the configured prices from Stripe. Each retrieve is
 * wrapped in its own try/catch so a single bad ID (or missing amount/recurring)
 * is skipped rather than failing the whole batch — so this never rejects.
 */
async function fetchPricesFromStripe(stripe: Stripe): Promise<PriceInfo[]> {
  const resolved = await Promise.all(
    getConfiguredPriceIds().map(async ({ tier, cycle, priceId }): Promise<PriceInfo | null> => {
      try {
        const price = await stripe.prices.retrieve(priceId);
        if (price.unit_amount == null || !price.recurring) return null;
        return {
          tier,
          cycle,
          unitAmount: price.unit_amount,
          currency: price.currency,
          interval: price.recurring.interval === 'year' ? 'year' : 'month',
        };
      } catch (err) {
        console.warn(`[Prices] Failed to retrieve price ${priceId}:`, err instanceof Error ? err.message : String(err));
        return null;
      }
    }),
  );
  return resolved.filter((p): p is PriceInfo => p !== null);
}

// --- Main entry point ---

// In-isolate memo for the public /prices route (per-isolate, best-effort).
const PRICES_TTL_MS = 10 * 60 * 1000;
let pricesCache: { prices: PriceInfo[]; at: number } | null = null;
let pricesInFlight: Promise<PriceInfo[]> | null = null;

Deno.serve(async (request: Request) => {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin') || '';
  const headers = corsHeaders(origin);

  const preflight = handleCorsPreflightIfNeeded(request, headers);
  if (preflight) return preflight;

  const path = url.pathname.replace(/^\/stripe/, '') || '/';

  // Per-route rate limiting (webhook and read-only routes excluded)
  if (path === '/portal' || path === '/portal/session') {
    const rl = rateLimitResponse(request, headers, 10, 60_000, 'stripe:portal');
    if (rl) return rl;
  } else if (path === '/customer-session') {
    const rl = rateLimitResponse(request, headers, 10, 60_000, 'stripe:customer-session');
    if (rl) return rl;
  } else if (path === '/license-key') {
    const rl = rateLimitResponse(request, headers, 5, 60_000, 'stripe:license-key');
    if (rl) return rl;
  } else if (path === '/prices') {
    // Lenient cap for a public endpoint — the in-isolate memo is per-isolate
    // (not a global bound) and the cold-miss path has no in-flight de-dupe,
    // so this bounds the worst-case Stripe amplification from concurrent misses.
    const rl = rateLimitResponse(request, headers, 60, 60_000, 'stripe:prices');
    if (rl) return rl;
  }

  try {
    switch (path) {
      case '/webhook':
        if (request.method !== 'POST') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handleWebhook(request);

      case '/verify':
        if (request.method !== 'GET') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handleVerify(request, headers);

      case '/portal/session':
        if (request.method !== 'GET') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handleDirectPortalSession(request, headers);

      case '/portal':
        if (request.method !== 'GET') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handlePortal(request, headers);

      case '/customer-session':
        if (request.method !== 'POST') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handleCustomerSession(request, headers);

      case '/license-key':
        if (request.method !== 'POST') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handleLicenseKey(request, headers);

      case '/prices':
        if (request.method !== 'GET') {
          return jsonResponse<ErrorResponse>({ error: 'Method not allowed' }, 405, headers);
        }
        return handlePrices(headers);

      default:
        return jsonResponse<ErrorResponse>({ error: 'Not found' }, 404, headers);
    }
  } catch (error) {
    console.error('Stripe function error:', error);
    return jsonResponse<ErrorResponse>(
      { error: 'Internal server error' },
      500,
      headers,
    );
  }
});
