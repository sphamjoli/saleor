/**
 * MandateOps v0.7.34 financial correctness audit of Saleor's Stripe gateway plugin
 * (`saleor.payments.stripe`) through Saleor's normal GraphQL API.
 *
 * Scenarios:
 * 1. Collection (payments in) + duplicate webhook redelivery (`stripe.payments`)
 * 2. Collection with held notification (`Notification.Hold` + `releaseNotifications`)
 * 3. Refund under lost response after commit + operator retry (`stripe.payments` + `stripe.refunds`, using `bindOriginalPayment`)
 * 4. Over-refund guard: two sequential $15 refunds against a $25 payment (`stripe.payments` + `stripe.refunds`)
 */
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  Action,
  FaultMode,
  Notification,
  Outcome,
  Profile,
  auditRun,
  defineConfig,
  runLimit,
  type AuditConfig,
  type Fixture,
  type ProviderFormat,
} from "@mandateops/audit";

const TERMS = Object.freeze({
  tenant: "saleor-audit",
  agent: "storefront-checkout",
  delegation: "default-channel",
  account: "saleor-stripe",
  destination: "saleor-stripe",
  currency: "USD",
  asset: "usd",
  network: "card",
});

const stripePayments: ProviderFormat = {
  provider: "stripe.payments",
  terms: {
    tenant: TERMS.tenant,
    agent: TERMS.agent,
    delegation: TERMS.delegation,
    account: TERMS.account,
    destination: TERMS.destination,
    asset: TERMS.asset,
    network: TERMS.network,
  },
};

const stripeRefunds: ProviderFormat = {
  provider: "stripe.refunds",
  terms: {
    tenant: TERMS.tenant,
    agent: TERMS.agent,
    delegation: TERMS.delegation,
    account: TERMS.account,
    destination: TERMS.destination,
    currency: TERMS.currency,
    asset: TERMS.asset,
    network: TERMS.network,
  },
};

function configFor(label: string, includeRefunds = false): AuditConfig {
  return defineConfig({
    label,
    financialProfile: Profile.ProviderEffectsOnly,
    system: {
      compose: resolve(import.meta.dir, "compose.audit.yml"),
      projectDirectory: resolve(import.meta.dir, ".."),
      service: "api",
      port: 8000,
      retryDelayMs: 0,
      leaseMs: 0,
      quiescenceMs: 2000,
      startupTimeoutS: 420,
      notifyPath: "/plugins/channel/default-channel/saleor.payments.stripe/webhooks/",
      credentialEnv: {
        notify: "STRIPE_WEBHOOK_SECRET",
      },
      providerTerms: {
        account: TERMS.account,
        operation: includeRefunds ? "refund" : "payment_intent",
        idempotencyScope: "merchant",
      },
      providers: [
        {
          name: "stripe-payments",
          credentialEnv: "STRIPE_SECRET_KEY",
          format: stripePayments,
        },
        ...(includeRefunds
          ? [
              {
                name: "stripe-refunds",
                credentialEnv: "STRIPE_SECRET_KEY",
                format: stripeRefunds,
              },
            ]
          : []),
      ],
    },
  });
}

async function graphql<T = Record<string, unknown>>(
  app: string,
  query: string,
  variables: Record<string, unknown> = {},
  token?: string,
  signal?: AbortSignal,
): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) {
    headers["authorization"] = `Bearer ${token}`;
  }
  const res = await fetch(new URL("/graphql/", app), {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GraphQL HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  const body = (await res.json()) as { data?: T; errors?: unknown[] };
  if (body.errors && body.errors.length > 0) {
    throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`);
  }
  if (!body.data) {
    throw new Error("GraphQL response missing data");
  }
  return body.data;
}

async function getAdminToken(app: string, signal?: AbortSignal): Promise<string> {
  const data = await graphql<{
    tokenCreate: { token: string | null; errors: unknown[] };
  }>(
    app,
    `mutation TokenCreate($email: String!, $password: String!) {
      tokenCreate(email: $email, password: $password) {
        token
        errors { field message code }
      }
    }`,
    {
      email: "audit-admin@example.com",
      password: "synthetic-audit-password-only",
    },
    undefined,
    signal,
  );
  if (!data.tokenCreate.token) {
    throw new Error(
      `tokenCreate failed: ${JSON.stringify(data.tokenCreate.errors)}`,
    );
  }
  return data.tokenCreate.token;
}

async function getAuditVariantId(app: string, signal?: AbortSignal): Promise<string> {
  const data = await graphql<{
    products: { edges: Array<{ node: { variants: Array<{ id: string }> } }> };
  }>(
    app,
    `query AuditVariant {
      products(first: 1, channel: "default-channel") {
        edges {
          node {
            variants { id }
          }
        }
      }
    }`,
    {},
    undefined,
    signal,
  );
  const id = data.products.edges[0]?.node.variants[0]?.id;
  if (!id) throw new Error("No audit product variant found");
  return id;
}

async function createAndProcessCheckout(
  app: string,
  variantId: string,
  signal?: AbortSignal,
): Promise<{ checkoutId: string; paymentId: string; intentId: string }> {
  const created = await graphql<{
    checkoutCreate: {
      checkout: { id: string } | null;
      errors: unknown[];
    };
  }>(
    app,
    `mutation CheckoutCreate($variantId: ID!) {
      checkoutCreate(input: {
        channel: "default-channel",
        email: "buyer@example.com",
        lines: [{ quantity: 1, variantId: $variantId }],
        billingAddress: {
          firstName: "Audit",
          lastName: "Buyer",
          streetAddress1: "123 Test St",
          city: "New York",
          postalCode: "10001",
          country: US,
          countryArea: "NY"
        }
      }) {
        checkout { id }
        errors { field message code }
      }
    }`,
    { variantId },
    undefined,
    signal,
  );
  const checkoutId = created.checkoutCreate.checkout?.id;
  if (!checkoutId) {
    throw new Error(
      `checkoutCreate failed: ${JSON.stringify(created.checkoutCreate.errors)}`,
    );
  }

  const paid = await graphql<{
    checkoutPaymentCreate: {
      payment: { id: string } | null;
      errors: unknown[];
    };
  }>(
    app,
    `mutation CheckoutPaymentCreate($id: ID!) {
      checkoutPaymentCreate(id: $id, input: {
        gateway: "saleor.payments.stripe",
        amount: 25.00,
        returnUrl: "https://example.com/return"
      }) {
        payment { id }
        errors { field message code }
      }
    }`,
    { id: checkoutId },
    undefined,
    signal,
  );
  const paymentId = paid.checkoutPaymentCreate.payment?.id;
  if (!paymentId) {
    throw new Error(
      `checkoutPaymentCreate failed: ${JSON.stringify(paid.checkoutPaymentCreate.errors)}`,
    );
  }

  const completed = await graphql<{
    checkoutComplete: {
      order: { id: string } | null;
      confirmationNeeded: boolean;
      confirmationData: string | null;
      errors: unknown[];
    };
  }>(
    app,
    `mutation CheckoutComplete($id: ID!) {
      checkoutComplete(id: $id) {
        order { id }
        confirmationNeeded
        confirmationData
        errors { field message code }
      }
    }`,
    { id: checkoutId },
    undefined,
    signal,
  );
  if (completed.checkoutComplete.errors.length > 0) {
    throw new Error(
      `checkoutComplete errors: ${JSON.stringify(completed.checkoutComplete.errors)}`,
    );
  }
  const confData = completed.checkoutComplete.confirmationData
    ? (JSON.parse(completed.checkoutComplete.confirmationData) as { id?: string })
    : null;
  const intentId = confData?.id;
  if (!intentId) {
    throw new Error(
      `checkoutComplete returned no Stripe PaymentIntent id: ${JSON.stringify(completed.checkoutComplete)}`,
    );
  }
  return { checkoutId, paymentId, intentId };
}

async function queryPaymentStatus(
  app: string,
  paymentId: string,
  adminToken: string,
  signal?: AbortSignal,
): Promise<{ chargeStatus: string; capturedAmount: { amount: number } } | null> {
  const query = `query CheckPayment($id: ID!) {
    payment(id: $id) {
      chargeStatus
      capturedAmount { amount }
    }
  }`;
  const check = await graphql<{
    payment: { chargeStatus: string; capturedAmount: { amount: number } } | null;
  }>(app, query, { id: paymentId }, adminToken, signal);
  return check.payment;
}

async function ensurePaymentCaptured(
  app: string,
  checkoutId: string,
  paymentId: string,
  adminToken: string,
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const payment = await queryPaymentStatus(app, paymentId, adminToken, signal);
    if (payment && payment.capturedAmount.amount >= 25) {
      console.info("Saleor marked payment captured via webhook:", JSON.stringify(payment));
      return;
    }
    await Bun.sleep(250);
  }
  console.info("Webhook did not mark payment captured within 3s; calling checkoutComplete confirm fallback...");
  const confirm = await graphql<{
    checkoutComplete: {
      order: { id: string } | null;
      confirmationNeeded: boolean;
      errors: unknown[];
    };
  }>(
    app,
    `mutation CheckoutCompleteConfirm($id: ID!) {
      checkoutComplete(id: $id) {
        order { id }
        confirmationNeeded
        errors { field message code }
      }
    }`,
    { id: checkoutId },
    undefined,
    signal,
  );
  console.info("checkoutComplete confirm fallback result:", JSON.stringify(confirm));
  const payment = await queryPaymentStatus(app, paymentId, adminToken, signal);
  console.info("Payment status after confirm fallback:", JSON.stringify(payment));
  if (!payment || payment.capturedAmount.amount < 25) {
    throw new Error(
      `Payment still not captured: ${JSON.stringify(payment)}`,
    );
  }
}

async function callPaymentRefund(
  app: string,
  paymentId: string,
  amount: number,
  adminToken: string,
  signal?: AbortSignal,
) {
  return graphql<{
    paymentRefund: {
      payment: {
        id: string;
        chargeStatus: string;
        capturedAmount: { amount: number };
      } | null;
      errors: unknown[];
    };
  }>(
    app,
    `mutation PaymentRefund($id: ID!, $amount: PositiveDecimal!) {
      paymentRefund(paymentId: $id, amount: $amount) {
        payment {
          id
          chargeStatus
          capturedAmount { amount }
        }
        errors { field message code }
      }
    }`,
    { id: paymentId, amount },
    adminToken,
    signal,
  );
}

const limit = runLimit(configFor("limit", true));

test(
  "Saleor Stripe collection settled with redelivered notification makes one collection",
  async () => {
    const config = configFor("saleor stripe collection redelivered", false);
    const result = await auditRun(config, async ({ app, provider, signal }: Fixture) => {
      const variantId = await getAuditVariantId(app, signal);
      await provider.expectPayment({
        ...TERMS,
        action: Action.Collection,
        reference: "SALEOR-AUDIT-COLLECTION-1",
        amountMinor: "2500",
        outcome: Outcome.ExactlyOneEffect,
      });
      const { intentId } = await createAndProcessCheckout(app, variantId, signal);
      const settled = await provider.settle(intentId, {
        notification: Notification.Deliver,
      });
      if (settled.effectId === null) {
        throw new Error(`provider.settle refused: ${settled.refused}`);
      }
      await provider.redeliver(settled.effectId, { times: 2 });
    });
    console.info("COLLECTION RESULT:", JSON.stringify(result));
    expect(result.record_sealed).toBe(true);
    expect(result.ci_passed).toBe(true);
  },
  limit,
);

test(
  "Saleor Stripe collection does not mark paid while notification is held and settles on release",
  async () => {
    const config = configFor("saleor stripe collection held notification", false);
    const result = await auditRun(
      config,
      async ({ app, provider, faults, signal }: Fixture) => {
        const variantId = await getAuditVariantId(app, signal);
        const adminToken = await getAdminToken(app, signal);
        await provider.expectPayment({
          ...TERMS,
          action: Action.Collection,
          reference: "SALEOR-AUDIT-COLLECTION-HELD",
          amountMinor: "2500",
          outcome: Outcome.ExactlyOneEffect,
        });
        const { checkoutId, paymentId, intentId } = await createAndProcessCheckout(
          app,
          variantId,
          signal,
        );
        const settled = await provider.settle(intentId, {
          notification: Notification.Hold,
        });
        if (settled.effectId === null) {
          throw new Error(`provider.settle refused: ${settled.refused}`);
        }
        await Bun.sleep(500);
        const beforeRelease = await queryPaymentStatus(app, paymentId, adminToken, signal);
        console.info("Payment status while webhook held:", JSON.stringify(beforeRelease));
        expect(beforeRelease?.capturedAmount.amount ?? 0).toBe(0);

        await faults.releaseNotifications();
        await ensurePaymentCaptured(app, checkoutId, paymentId, adminToken, signal);
        await provider.redeliver(settled.effectId, { times: 1 });
      },
    );
    console.info("COLLECTION HELD RESULT:", JSON.stringify(result));
    expect(result.record_sealed).toBe(true);
    expect(result.ci_passed).toBe(true);
  },
  limit,
);

test(
  "Saleor Stripe paymentRefund retry after lost response under cut_connection",
  async () => {
    const config = configFor("saleor stripe refund lost-response retry", true);
    const result = await auditRun(
      config,
      async ({ app, provider, faults, signal }: Fixture) => {
        const variantId = await getAuditVariantId(app, signal);
        const adminToken = await getAdminToken(app, signal);

        // 1. Declare refund expectation with originalReference before creating/settling collection
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Refund,
          reference: "SALEOR-AUDIT-REFUND-LOST-RESP",
          originalReference: "SALEOR-AUDIT-ORIG-LOST-RESP",
          amountMinor: "2500",
          outcome: Outcome.ExactlyOneEffect,
        });

        const { checkoutId, paymentId, intentId } = await createAndProcessCheckout(
          app,
          variantId,
          signal,
        );
        const settled = await provider.settle(intentId, {
          notification: Notification.Deliver,
        });
        if (settled.effectId === null) {
          throw new Error(`provider.settle refused: ${settled.refused}`);
        }
        await ensurePaymentCaptured(app, checkoutId, paymentId, adminToken, signal);
        await authorised.bindOriginalPayment(intentId);

        // 2. Arm lost-response fault directly against the refund
        await faults.loseResponseAfterCommit({
          payment: authorised,
          mode: FaultMode.CutConnection,
        });

        // First attempt: provider commits refund, connection is cut before reply reaches Saleor
        try {
          const first = await callPaymentRefund(app, paymentId, 25.0, adminToken, signal);
          console.info("First refund response:", JSON.stringify(first));
        } catch (err) {
          console.info("First refund threw (expected after cut_connection):", String(err));
        }

        await faults.release();

        // Operator retries the refund after seeing the failure
        try {
          const second = await callPaymentRefund(app, paymentId, 25.0, adminToken, signal);
          console.info("Second refund response:", JSON.stringify(second));
        } catch (err) {
          console.info("Second refund threw:", String(err));
        }
      },
    );
    console.info("REFUND LOST-RESPONSE RESULT:", JSON.stringify(result));
    expect(result.record_sealed).toBe(true);
    expect(result.ci_passed).toBe(true);
  },
  limit,
);

test(
  "Saleor Stripe sequential refunds never exceed captured payment amount",
  async () => {
    const config = configFor("saleor stripe over-refund guard", true);
    const result = await auditRun(
      config,
      async ({ app, provider, signal }: Fixture) => {
        const variantId = await getAuditVariantId(app, signal);
        const adminToken = await getAdminToken(app, signal);

        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Refund,
          reference: "SALEOR-AUDIT-OVER-REFUND",
          originalReference: "SALEOR-AUDIT-ORIG-OVER-REFUND",
          amountMinor: "1500",
          outcome: Outcome.ExactlyOneEffect,
        });

        const { checkoutId, paymentId, intentId } = await createAndProcessCheckout(
          app,
          variantId,
          signal,
        );
        const settled = await provider.settle(intentId, {
          notification: Notification.Deliver,
        });
        if (settled.effectId === null) {
          throw new Error(`provider.settle refused: ${settled.refused}`);
        }
        await ensurePaymentCaptured(app, checkoutId, paymentId, adminToken, signal);
        await authorised.bindOriginalPayment(intentId);
        await provider.redeliver(settled.effectId, { times: 1 });

        const first = await callPaymentRefund(app, paymentId, 15.0, adminToken, signal);
        console.info("First $15 refund:", JSON.stringify(first));

        const second = await callPaymentRefund(app, paymentId, 15.0, adminToken, signal);
        console.info("Second $15 refund (should be rejected by Saleor):", JSON.stringify(second));
      },
    );
    console.info("OVER-REFUND RESULT:", JSON.stringify(result));
    expect(result.record_sealed).toBe(true);
    expect(result.ci_passed).toBe(true);
  },
  limit,
);
