import "server-only";

/**
 * Online payment provider seam.
 *
 * No provider is connected yet, so every payment is settled the way package
 * subscriptions already are: the user pays offline using the instructions an
 * admin sets in the settings, and an admin confirms the money arrived. Nothing
 * here (or anywhere else) marks a payment as paid on its own.
 *
 * To connect a real gateway (for example a local acquiring bank or card
 * processor):
 *   1. Implement `PaymentProvider` in a new file next to this one.
 *   2. Return it from `paymentProvider()` when its credentials are configured
 *      (PAYMENT_PROVIDER plus that provider's merchant id / secret env vars).
 *   3. Add a webhook route that verifies the provider's signature and then calls
 *      `markPaymentPaid(paymentId, { provider, providerRef })` from
 *      server/billing.ts. Never trust a redirect back from the checkout page
 *      as proof of payment.
 */
export interface PaymentProvider {
  /** Stored on the payment row ("payriff", "epoint", …). */
  readonly name: string;
  /** Starts a hosted checkout and returns where to send the user. */
  createCheckout(payment: { id: string; amount: number; currency: string; description: string; returnUrl: string }): Promise<{ redirectUrl: string; providerRef: string }>;
}

/** The configured online provider, or null while payments are confirmed manually. */
export function paymentProvider(): PaymentProvider | null {
  // No gateway integration ships with the project. See the comment above.
  return null;
}

export const onlinePaymentsEnabled = () => paymentProvider() !== null;
