/**
 * MandateOps financial correctness audit of Saleor's Stripe gateway plugin
 * (`saleor.payments.stripe`) through Saleor's normal GraphQL API.
 *
 * Scenarios:
 * 1. Collection (payments in) + duplicate webhook redelivery (`stripe.payments`)
 * 2. Refund under lost response after commit + operator retry (`stripe.refunds`)
 */
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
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
    asset: TERMS.asset,
    network: TERMS.network,
  },
};

function configFor(label: string, includeRefunds = false): AuditConfig {
  return defineConfig({
    label,
    financialProfile: "provider-effects-only",
    runsDirectory: resolve(import.meta.dir, "runs"),
    system: {
      compose: resolve(import.meta.dir, "compose.audit.yml"),
      projectDirectory: resolve(import.meta.dir, ".."),
      service: "api",
      port: 8000,
      retryDelayMs: 0,
      leaseMs: 0,
      quiescenceMs: 2000,
      startupTimeoutS: 300,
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
          redirect: "hosts",
          credentialEnv: "STRIPE_SECRET_KEY",
          format: stripePayments,
        },
        ...(includeRefunds
          ? [
              {
                name: "stripe-refunds",
                redirect: "hosts" as const,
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

const limit = runLimit(configFor("limit", true));

test(
  "Saleor Stripe collection settled with redelivered notification makes one collection",
  async () => {
    const config = configFor("saleor stripe collection redelivered", false);
    const result = await auditRun(config, async ({ app, provider, signal }: Fixture) => {
      const variantId = await getAuditVariantId(app, signal);
      await provider.expectPayment({
        ...TERMS,
        action: "collection",
        reference: "SALEOR-AUDIT-COLLECTION-1",
        amountMinor: "2500",
        outcome: "exactly_one_effect",
      });
      const { intentId } = await createAndProcessCheckout(app, variantId, signal);
      const settled = await provider.settle(intentId);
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
  "Saleor Stripe paymentRefund retry after lost response does not double-refund",
  async () => {
    const config = configFor("saleor stripe refund lost-response retry", true);
    const result = await auditRun(
      config,
      async ({ app, provider, faults, signal }: Fixture) => {
        const variantId = await getAuditVariantId(app, signal);
        const adminToken = await getAdminToken(app, signal);

        // 1. Create and settle the original payment
        const { paymentId, intentId } = await createAndProcessCheckout(
          app,
          variantId,
          signal,
        );
        const settled = await provider.settle(intentId);
        if (settled.effectId === null) {
          throw new Error(`provider.settle refused: ${settled.refused}`);
        }

        // Wait briefly for Saleor webhook handler to record the CAPTURE transaction
        let captured = false;
        for (let i = 0; i < 30; i++) {
          const check = await graphql<{
            payment: { chargeStatus: string; capturedAmount: { amount: number } } | null;
          }>(
            app,
            `query CheckPayment($id: ID!) {
              payment(id: $id) {
                chargeStatus
                capturedAmount { amount }
              }
            }`,
            { id: paymentId },
            adminToken,
            signal,
          );
          if (check.payment && check.payment.capturedAmount.amount >= 25) {
            captured = true;
            break;
          }
          await Bun.sleep(250);
        }
        if (!captured) {
          // Fall back to checkoutComplete to trigger confirm_payment -> retrieve_payment_intent
          throw new Error("Payment was not marked captured after settle webhook");
        }

        // 2. Declare the refund expectation and arm lost-response fault
        const refundAuth = await provider.expectPayment({
          ...TERMS,
          action: "refund",
          reference: `REFUND-${intentId}`,
          originalReference: intentId,
          amountMinor: "2500",
          outcome: "exactly_one_effect",
        });
        await refundAuth.bindProviderPayment(intentId);

        await faults.loseResponseAfterCommit({
          payment: refundAuth,
          mode: "cut_connection",
        });

        const callRefund = () =>
          graphql<{
            paymentRefund: {
              payment: { id: string; chargeStatus: string } | null;
              errors: unknown[];
            };
          }>(
            app,
            `mutation PaymentRefund($id: ID!) {
              paymentRefund(paymentId: $id, amount: 25.00) {
                payment { id chargeStatus }
                errors { field message code }
              }
            }`,
            { id: paymentId },
            adminToken,
            signal,
          );

        // First attempt: provider commits refund, connection is cut before reply reaches Saleor
        try {
          await callRefund();
        } catch {
          // Expected: Saleor returns a payment error or HTTP error after connection cut
        }

        await faults.release();

        // Operator retries the refund after seeing the failure
        try {
          await callRefund();
        } catch {
          // Provider or Saleor may reject, or may double-refund
        }
      },
    );
    console.info("REFUND RESULT:", JSON.stringify(result));
    expect(result.record_sealed).toBe(true);
    expect(result.ci_passed).toBe(true);
  },
  limit,
);
