import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import Stripe from 'stripe';
import { DRIZZLE_DB } from '../../database/database.module';
import { REDIS_CLIENT } from '../../infra/redis.module';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { createClerkClient } from '@clerk/backend';
import { and, desc, eq } from 'drizzle-orm';
import {
  normalizePlanTier,
  PLAN_DEFAULTS,
  PLAN_REDIS_TTL_SEC,
  planRedisKey,
  PlanTier,
  usageRedisKey,
} from '../../configs';
import * as schema from '../../database/schema';
import { planCache, usageCache } from '../../guards/usage.guard';
type PaidPlan = 'starter' | 'pro' | 'business';

@Injectable()
export class BillingService {
  private readonly stripe!: Stripe;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: any,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly configService: ConfigService,
  ) {
    const stripeSecretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
    const webhookSecret = this.configService.get<string>(
      'STRIPE_WEBHOOK_SECRET',
    );

    if (!stripeSecretKey) {
      console.error('[BillingService] STRIPE_SECRET_KEY is missing');
      throw new Error('STRIPE_SECRET_KEY is not set');
    }
    this.stripe = new Stripe(stripeSecretKey);
  }
  async getCurrentPlan(req: any) {
    const userId = req.user?.id;
    try {
      const record = await this.db.query.plan.findFirst({
        where: (p: any) => eq(p.user_id, userId),
        columns: { name: true },
      });

      const normalizedPlan = normalizePlanTier(record?.name);

      return { plan: normalizedPlan };
    } catch (error) {
      console.error('[BillingService] getCurrentPlan:database query failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  private isPaidPlan(plan: string): plan is PaidPlan {
    return plan === 'starter' || plan === 'pro' || plan === 'business';
  }
  private getStripePriceId(plan: PaidPlan) {
    const priceIds: Record<PaidPlan, string | undefined> = {
      starter: this.configService.get<string>('STRIPE_STARTER_PRICE_ID'),
      pro: this.configService.get<string>('STRIPE_PRO_PRICE_ID'),
      business: this.configService.get<string>('STRIPE_BUSINESS_PRICE_ID'),
    };
    const priceId = priceIds[plan];
    if (!priceId) {
      console.error('[BillingService] Stripe price ID is missing', { plan });
      throw new InternalServerErrorException(
        `Missing stripe price id for ${plan}`,
      );
    }
    return priceId;
  }

  private async getClerkEmail(userId: string) {
    try {
      const clerkClient = createClerkClient({
        secretKey: process.env.CLERK_SECRET_KEY,
      });
      const u: any = await clerkClient.users.getUser(userId);
      const primaryId = u?.primaryEmailAddressId;
      const primary = u?.emailAddresses?.find((e: any) => e?.id === primaryId);
      const email =
        primary?.emailAddress ??
        u?.emailAddresses?.[0]?.emailAddress ??
        undefined;
      return email;
    } catch (error) {
      console.error('[BillingService] getClerkEmail:failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
  private async findStripeCustomerByEmail(email: string) {
    try {
      const customers = await this.stripe.customers.list({
        email,
        limit: 1,
      });
      const customer = customers.data[0];
      return customer;
    } catch (error) {
      console.error('[BillingService] findStripeCustomerByEmail:failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async ensureStripeCustomer(userId: string) {
    const email = await this.getClerkEmail(userId);
    if (!email) {
      console.error('[BillingService] ensureStripeCustomer:no Clerk email', {
        userId,
      });
      throw new Error('Missing user email');
    }

    const record = await this.db.query.plan.findFirst({
      where: (p: any) => eq(p.user_id, userId),
      columns: {
        name: true,
        stripe_customer_id: true,
      },
    });
    const stripeCustomer = await this.findStripeCustomerByEmail(email);
    const currentPlan = normalizePlanTier(record?.name);

    if (stripeCustomer) {
      return {
        customerId: stripeCustomer.id,
        currentPlan,
      };
    }
    const customer = await this.stripe.customers.create({
      email,
      metadata: { userId },
    });
    return { customerId: customer.id, currentPlan };
  }

  async createBillingSession(userId: string, selectedPlan: string) {
    const plan = selectedPlan?.toLowerCase();
    if (!this.isPaidPlan(plan)) {
      console.error('[BillingService] createBillingSession:invalid plan', {
        userId,
        selectedPlan,
        normalizedPlan: plan,
      });
      throw new BadRequestException(
        'Choose starter, pro or business to create a billing session',
      );
    }
    const priceId = this.getStripePriceId(plan);
    const appUrl = this.configService.get<string>(
      'APP_URL',
      'http://localhost:3001',
    );

    const { customerId } = await this.ensureStripeCustomer(userId);

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      client_reference_id: userId,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      metadata: {
        userId,
        plan,
      },
      subscription_data: {
        metadata: {
          userId,
          plan,
        },
      },
      success_url: `${appUrl}/settings?checkout=success&plan=${plan}`,
      cancel_url: `${appUrl}/settings?checkout=canceled`,
    });

    if (!session.url) {
      console.error('[BillingService] createBillingSession:no Checkout URL', {
        userId,
        sessionId: session.id,
      });
      throw new InternalServerErrorException(
        'Stripe did not return a checkout URL',
      );
    }
    return {
      url: session.url,
    };
  }
  async createPortalSessions(userId: string) {
    const { customerId, currentPlan } = await this.ensureStripeCustomer(userId);
    if (currentPlan === PlanTier.FREE) {
      throw new BadRequestException(
        'Free Plan users do not have a stripe billing portal yet',
      );
    }

    const appUrl = this.configService.get<string>(
      'APP_URL',
      'http://localhost:3001',
    );
    const session = await this.stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${appUrl}/settings`,
    });
    return {
      url: session.url,
    };
  }
  async getInvoices(userId: string) {
    const invoices = await this.db
      .select()
      .from(schema.payment_invoices)
      .where(eq(schema.payment_invoices.user_id, userId))
      .orderBy(desc(schema.payment_invoices.created_at));

    return { invoices };
  }
  async handleStripeWebhook(signature: string | undefined, rawBody: Buffer) {
    const webhookSecret = this.configService.get<string>(
      'STRIPE_WEBHOOK_SECRET',
    );
    if (!webhookSecret) {
      console.error(
        '[BillingService] handleStripeWebhook:secret not configured',
      );
      throw new InternalServerErrorException(
        'STRIPE_WEBHOOK_SECRET is not set',
      );
    }
    if (!signature) {
      console.error(
        '[BillingService] handleStripeWebhook:signature header missing',
      );
      throw new BadRequestException('Missing stripe signature');
    }
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      console.error(
        '[BillingService] handleStripeWebhook:raw body missing or not a Buffer',
      );
      throw new BadRequestException(
        'Raw request body is required for Stripe signature verification',
      );
    }
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signature,
        webhookSecret,
      );
    } catch (error) {
      console.error(
        '[BillingService] Stripe webhook signature verification failed',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
      throw new BadRequestException('Invalid Stripe webhook signature');
    }

    try {
      switch (event.type) {
        case 'checkout.session.completed': {
          await this.activatePlanFromCheckoutSession(
            event.data.object as Stripe.Checkout.Session,
          );
          break;
        }
        case 'customer.subscription.created':
        case 'customer.subscription.updated': {
          await this.activatePlanFromSubscription(
            event.data.object as Stripe.Subscription,
          );
          break;
        }
        case 'invoice.created':
        case 'invoice.finalized':
        case 'invoice.voided':
          await this.saveInvoice(event.data.object as Stripe.Invoice);
          break;
        case 'invoice.paid':
        case 'invoice.payment_succeeded': {
          const invoice = event.data.object as Stripe.Invoice;

          await this.saveInvoice(invoice);
          await this.activatePlanFromInvoice(invoice);
          break;
        }
        default:
          console.log('[BillingService] Stripe event ignored (no handler)', {
            eventId: event.id,
            eventType: event.type,
          });
          break;
      }
    } catch (error) {
      throw error;
    }
    return { received: true };
  }

  private async activatePlanFromSubscription(
    subscription: Stripe.Subscription,
  ) {
    const subscriptionData = subscription as any;
    const userId = subscription.metadata?.userId;
    const stripePriceId = subscriptionData.items?.data?.[0]?.price?.id;
    const plan = this.resolvePaidPlan(
      subscription.metadata?.plan,
      stripePriceId,
    );

    if (!userId || plan === PlanTier.FREE) {
      console.error('[BillingService] activatePlanFromSubscription:skipped', {
        subscriptionId: subscription.id,
        missingUserId: !userId,
        planResolvedAsFree: plan === PlanTier.FREE,
      });
      return;
    }
    const stripeCustomerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;
    await this.activatePaidPlan({
      userId,
      plan,
      stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      stripePriceId,
    });
  }

  private async activatePlanFromInvoice(invoice: Stripe.Invoice) {
    const invoiceData = invoice as any;
    const stripeCustomerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;
    const stripeSubscriptionId =
      typeof invoiceData.subscription === 'string'
        ? invoiceData.subscription
        : invoiceData.subscription?.id ||
          invoiceData.parent?.subscription_details?.subscription;
    const stripePriceId = invoiceData.lines?.data?.[0]?.price?.id;
    const plan = this.resolvePaidPlan(
      invoice.metadata?.plan ||
        invoiceData?.subscription_details?.metadata?.plan ||
        invoiceData.parent?.subscription_details?.metadata?.plan,
      stripePriceId,
    );
    const userId = await this.getUserIdForInvoice(
      invoice,
      stripeCustomerId,
      stripeSubscriptionId,
    );

    if (!userId || plan === PlanTier.FREE) {
      console.error('[BillingService] activatePlanFromInvoice:skipped', {
        invoiceId: invoice.id,
        missingUserId: !userId,
        planResolvedAsFree: plan === PlanTier.FREE,
      });
      return;
    }
    await this.activatePaidPlan({
      userId,
      plan,
      stripeCustomerId,
      stripeSubscriptionId,
      stripePriceId,
    });
  }

  private getPlanFromPriceId(stripePriceId?: string) {
    if (!stripePriceId) {
      console.warn(
        '[BillingService] getPlanFromPriceId:no price ID; using free',
      );
      return PlanTier.FREE;
    }
    const priceIdToPlan: Record<string, PlanTier> = {
      [this.getStripePriceId('starter')]: PlanTier.STARTER,
      [this.getStripePriceId('pro')]: PlanTier.PRO,
      [this.getStripePriceId('business')]: PlanTier.BUSINESS,
    };
    const resolvedPlan = priceIdToPlan[stripePriceId] ?? PlanTier.FREE;
    console.log('[BillingService] getPlanFromPriceId:result', {
      stripePriceId,
      resolvedPlan,
      matchedConfiguredPrice: resolvedPlan !== PlanTier.FREE,
    });
    return resolvedPlan;
  }

  private resolvePaidPlan(rawPlan?: string | null, stripePriceId?: string) {
    const normalizedPlan = normalizePlanTier(rawPlan);
    const resolvedPlan =
      normalizedPlan !== PlanTier.FREE
        ? normalizedPlan
        : this.getPlanFromPriceId(stripePriceId);
    return resolvedPlan;
  }
  private async activatePlanFromCheckoutSession(
    session: Stripe.Checkout.Session,
  ) {
    const sessionData = session as any;
    const userId =
      session.client_reference_id ||
      session.metadata?.userId ||
      session.metadata?.user_id;
    const stripePriceId = sessionData.line_items?.data?.[0]?.price?.id;
    const plan = this.resolvePaidPlan(session.metadata?.plan, stripePriceId);

    if (!userId || plan === PlanTier.FREE) {
      console.error('PLAN ACTIVATION SKIPPED', {
        missingUserId: !userId,
        planResolvedAsFree: plan === PlanTier.FREE,
      });
      return;
    }
    const stripeCustomerId =
      typeof session.customer === 'string'
        ? session.customer
        : session.customer?.id;
    const stripeSubscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;
    await this.activatePaidPlan({
      userId,
      plan,
      stripeCustomerId,
      stripeSubscriptionId,
      stripePriceId,
    });
  }
  private async activatePaidPlan({
    userId,
    plan,
    stripeCustomerId,
    stripeSubscriptionId,
    stripePriceId,
  }: {
    userId: string;
    plan: PlanTier;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    stripePriceId?: string;
  }) {
    const now = new Date();
    const planDefaults = PLAN_DEFAULTS[plan] ?? PLAN_DEFAULTS[PlanTier.FREE];

    try {
      await this.updatePlanResources({
        userId,
        plan,
        stripeCustomerId,
        stripeSubscriptionId,
        stripePriceId,
        updatedAt: now,
      });

      await this.updateUsageSources({
        userId,
        eventsLimit: planDefaults.events_limit,
        updatedAt: now,
      });
    } catch (error) {
      console.error('[BillingService] activatePaidPlan:failed', {
        userId,
        plan,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
  }
  private async updatePlanResources({
    userId,
    plan,
    stripeCustomerId,
    stripeSubscriptionId,
    stripePriceId,
    updatedAt,
  }: {
    userId: string;
    plan: PlanTier;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    stripePriceId?: string;
    updatedAt: Date;
  }) {
    const lruKey = `plan:${userId}`;
    const redisKey = planRedisKey(userId);
    planCache.set(lruKey, { name: plan });
    await this.redis.hset(redisKey, {
      name: plan,
    });

    await this.redis.expire(redisKey, PLAN_REDIS_TTL_SEC);
    await this.db
      .insert(schema.plan)
      .values({
        user_id: userId,
        name: plan,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: stripeSubscriptionId,
        stripe_price_id: stripePriceId,
        created_at: updatedAt,
        updated_at: updatedAt,
      })
      .onConflictDoUpdate({
        target: schema.plan.user_id,
        set: {
          name: plan,
          stripe_customer_id: stripeCustomerId,
          stripe_subscription_id: stripeSubscriptionId,
          updated_at: updatedAt,
        },
      });
  }

  private async updateUsageSources({
    userId,
    eventsLimit,
    updatedAt,
  }: {
    userId: string;
    eventsLimit: number;
    updatedAt: Date;
  }) {
    const lruKey = `usage:${userId}`;
    const redisKey = usageRedisKey(userId);
    const currentUsage = usageCache.get(lruKey);
    const record = currentUsage
      ? undefined
      : await this.db.query.usage.findFirst({
          where: (usage) => eq(usage.user_id, userId),
          columns: {
            events_used: true,
          },
        });

    const eventsUsed = currentUsage?.events_used ?? record?.events_used ?? 0;
    usageCache.set(lruKey, {
      events_used: eventsUsed,
      events_limit: eventsLimit,
    });

    await this.redis.hset(redisKey, {
      events_used: eventsUsed.toString(),
      events_limit: eventsLimit.toString(),
    });

    await this.redis.expire(redisKey, PLAN_REDIS_TTL_SEC);
    await this.db
      .insert(schema.usage)
      .values({
        user_id: userId,
        events_used: eventsUsed,
        events_limit: eventsLimit,
        created_at: updatedAt,
        updated_at: updatedAt,
      })
      .onConflictDoUpdate({
        target: schema.usage.user_id,
        set: {
          events_limit: eventsLimit,
          updated_at: updatedAt,
        },
      });
  }
  private async getUserIdForInvoice(
    invoice: Stripe.Invoice,
    stripeCustomerId?: string,
    stripeSubscriptionId?: string,
  ) {
    const invoiceData = invoice as any;
    const metadataUserId =
      invoice.metadata?.userId ||
      invoiceData.subscription_details?.metadata?.userId ||
      invoiceData.parent?.subscription_details?.metadata?.userId;
    if (metadataUserId) {
      return metadataUserId;
    }
    if (stripeSubscriptionId) {
      const plan = await this.db.query.plan.findFirst({
        where: (planTable) =>
          eq(planTable.stripe_subscription_id, stripeSubscriptionId),
        columns: {
          user_id: true,
        },
      });
      if (plan?.user_id) {
        return plan.user_id;
      }
    }
    if (stripeCustomerId) {
      const plan = await this.db.query.plan.findFirst({
        where: (planTable) =>
          eq(planTable.stripe_customer_id, stripeCustomerId),
        columns: {
          user_id: true,
        },
      });
      return plan?.user_id;
    }
    console.warn('[BillingService] getUserIdForInvoice:no matching user', {
      invoiceId: invoice.id,
    });
  }

  private fromUnix(value?: number | null) {
    return value ? new Date(value * 1000) : null;
  }
  private async saveInvoice(invoice: Stripe.Invoice) {
    const stripeInvoiceId = invoice.id;

    if (!stripeInvoiceId) {
      console.warn('[BillingService] Invoice has no ID; skipping');
      return;
    }

    const invoiceData = invoice as any;

    const stripeCustomerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;

    const stripeSubscriptionId =
      typeof invoiceData.subscription === 'string'
        ? invoiceData.subscription
        : invoiceData.subscription?.id ||
          invoiceData.parent?.subscription_details?.subscription;

    console.log('[BillingService] Saving Stripe invoice', {
      stripeInvoiceId,
      status: invoice.status,
      stripeCustomerId,
      stripeSubscriptionId,
    });

    const userId = await this.getUserIdForInvoice(
      invoice,
      stripeCustomerId,
      stripeSubscriptionId,
    );

    if (!userId) {
      console.warn('[BillingService] Cannot associate invoice with user', {
        stripeInvoiceId,
        stripeCustomerId,
        stripeSubscriptionId,
      });
      return;
    }

    const firstLinePeriod = invoiceData.lines?.data?.[0]?.period;

    const values = {
      user_id: userId,
      stripe_invoice_id: stripeInvoiceId,
      status: invoice.status,
      currency: invoice.currency,
      amount_due: invoice.amount_due,
      amount_paid: invoice.amount_paid,
      hosted_invoice_url: invoice.hosted_invoice_url,
      invoice_pdf: invoice.invoice_pdf,
      period_start: this.fromUnix(
        firstLinePeriod?.start ?? invoiceData.period_start,
      ),
      period_end: this.fromUnix(firstLinePeriod?.end ?? invoiceData.period_end),
      created_at: this.fromUnix(invoice.created) ?? new Date(),
    };

    console.log('[BillingService] Writing invoice to database', {
      stripeInvoiceId,
      userId,
      status: values.status,
      amountPaid: values.amount_paid,
    });

    try {
      await this.db
        .insert(schema.payment_invoices)
        .values(values)
        .onConflictDoUpdate({
          target: schema.payment_invoices.stripe_invoice_id,
          set: {
            status: values.status,
            currency: values.currency,
            amount_due: values.amount_due,
            amount_paid: values.amount_paid,
            hosted_invoice_url: values.hosted_invoice_url,
            invoice_pdf: values.invoice_pdf,
            period_start: values.period_start,
            period_end: values.period_end,
          },
        });

      console.log('[BillingService] Invoice saved successfully', {
        stripeInvoiceId,
        userId,
      });
    } catch (error) {
      console.error('[BillingService] Invoice database write failed', {
        stripeInvoiceId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });

      throw error;
    }
  }
}
