import crypto from "crypto";
import { pool } from "../database/pool.js";
import { AppError, ErrorCodes } from "../constants/errors.js";
import {
  PaymentProvider,
  PaymentProviderRegistry,
  StripePaymentProvider,
} from "./payments/PaymentProvider.js";
import { DonationService } from "./DonationService.js";
import { NotificationService } from "./NotificationService.js";
import { auth } from "../config/auth.js";

export interface PaymentIntentResult {
  paymentId: string;
  enrollmentId?: string;
  amount: number;
  currency: string;
  cohortId: string;
  status: string;
  checkoutUrl?: string;
  sessionId?: string;
  internalReference?: string;
  provider?: string;
  instructions?: string;
  isUssd?: boolean;
}

export class PaymentService {
  /**
   * Register or override a payment provider
   */
  static registerProvider(provider: PaymentProvider) {
    (PaymentProviderRegistry as any).providers[provider.name.toUpperCase()] = provider;
  }

  static getProvider(name: string = "PAYPAL"): PaymentProvider {
    return PaymentProviderRegistry.getProvider(name);
  }

  static isProviderEnabled(name: string): boolean {
    return PaymentProviderRegistry.isProviderEnabled(name);
  }

  /**
   * Creates a payment intent for a Cohort Enrollment.
   * Pulls price STRICTLY from cohort.fee_amount (fallback to program price if 0).
   * NEVER accepts or trusts client-supplied price.
   */
  static async createPaymentIntent({
    cohortId,
    enrollmentId,
    userId,
    applicationId,
    currency = "USD",
    provider = "PAYPAL",
    customerEmail,
    cohortName,
    paymMethod,
    phoneNumber,
  }: {
    cohortId?: string;
    enrollmentId?: string;
    userId?: string;
    applicationId?: string;
    currency?: "USD" | "EUR" | "HTG" | string;
    provider?: string;
    customerEmail?: string;
    cohortName?: string;
    paymMethod?: string;
    phoneNumber?: string;
  }): Promise<PaymentIntentResult> {
    const selectedProviderName = PaymentProviderRegistry.normalizeProviderName(provider || "PAYPAL");

    // Enforce provider availability - Reject new checkouts for disabled providers (e.g. Stripe)
    if (!PaymentProviderRegistry.isProviderEnabled(selectedProviderName)) {
      throw new AppError(
        403,
        "PROVIDER_DISABLED",
        `Payment method '${selectedProviderName}' is currently disabled.`
      );
    }

    const selectedCurrency = (currency?.toUpperCase() === "EUR" ? "EUR" : currency?.toUpperCase() === "HTG" ? "HTG" : "USD");
    let targetCohortId = cohortId;
    let targetUserId = userId;

    // 1. If enrollmentId provided, derive cohort and user from enrollment
    if (enrollmentId) {
      const enrollRes = await pool.query(
        `SELECT id, user_id, cohort_id, status, payment_status 
         FROM enrollments 
         WHERE id = $1`,
        [enrollmentId]
      );
      if (enrollRes.rows.length === 0) {
        throw new AppError(404, ErrorCodes.ENROLLMENT_NOT_FOUND, "Enrollment not found");
      }
      const en = enrollRes.rows[0];
      targetCohortId = en.cohort_id;
      targetUserId = targetUserId || en.user_id;

      if (en.payment_status === "PAID") {
        throw new AppError(400, ErrorCodes.VALIDATION_ERROR, "This enrollment is already paid.");
      }
    }

    // 2. If applicationId provided, derive cohort, user and customerEmail from application
    if (!targetCohortId && applicationId) {
      const appRes = await pool.query(
        `SELECT id, cohort_id, program_id, email, status, payment_status
         FROM applications
         WHERE id = $1`,
        [applicationId]
      );
      if (appRes.rows.length > 0) {
        const app = appRes.rows[0];
        targetCohortId = app.cohort_id;
        if (!customerEmail) customerEmail = app.email;
        if (!targetUserId && app.email) {
          const userRes = await pool.query(`SELECT id FROM users WHERE email = $1`, [app.email.toLowerCase()]);
          if (userRes.rows.length > 0) {
            targetUserId = userRes.rows[0].id;
          }
        }

        // If the application doesn't have a cohort_id explicitly assigned yet, find the active or upcoming cohort for its program
        if (!targetCohortId && app.program_id) {
          const autoCohortRes = await pool.query(
            `SELECT id FROM cohorts 
             WHERE program_id = $1 AND status IN ('UPCOMING', 'ACTIVE', 'ENROLLING')
             ORDER BY start_date ASC LIMIT 1`,
            [app.program_id]
          );
          if (autoCohortRes.rows.length > 0) {
            targetCohortId = autoCohortRes.rows[0].id;
            await pool.query(`UPDATE applications SET cohort_id = $1 WHERE id = $2`, [targetCohortId, applicationId]);
          } else {
            const anyCohortRes = await pool.query(
              `SELECT id FROM cohorts WHERE program_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [app.program_id]
            );
            if (anyCohortRes.rows.length > 0) {
              targetCohortId = anyCohortRes.rows[0].id;
              await pool.query(`UPDATE applications SET cohort_id = $1 WHERE id = $2`, [targetCohortId, applicationId]);
            }
          }
        }
      }
    }

    if (!targetCohortId) {
      throw new AppError(400, ErrorCodes.VALIDATION_ERROR, "Cohort ID is required to create a payment intent.");
    }

    // 2. Fetch exact official price strictly from cohort or program
    const cohortRes = await pool.query(
      `SELECT c.id as cohort_id, c.name_en as cohort_name_en, c.fee_amount, c.fee_currency,
              p.title_en as program_title_en, p.price as program_price, p.price_eur as program_price_eur, p.currency as program_currency
       FROM cohorts c
       JOIN programs p ON p.id = c.program_id
       WHERE c.id = $1`,
      [targetCohortId]
    );

    if (cohortRes.rows.length === 0) {
      throw new AppError(404, ErrorCodes.COHORT_NOT_FOUND, "Invalid cohort specified for payment");
    }

    const cohortData = cohortRes.rows[0];
    const { fee_amount, program_price, program_price_eur } = cohortData;
    const resolvedCohortName = cohortName || cohortData.cohort_name_en || cohortData.program_title_en || "ILSI Cohort";

    // Use cohort fee if set > 0, otherwise fallback to program template price
    let officialAmount: number;
    if (fee_amount && Number(fee_amount) > 0) {
      officialAmount = Number(fee_amount);
      if (selectedCurrency === "EUR" && (!cohortData.fee_currency || cohortData.fee_currency === "USD")) {
        officialAmount = Math.round(officialAmount * 0.92);
      }
    } else {
      officialAmount = selectedCurrency === "EUR"
        ? (program_price_eur ? Number(program_price_eur) : Math.round(Number(program_price) * 0.92))
        : Number(program_price);
    }

    // Security guard: Ensure tuition fee is strictly positive and finite
    if (!officialAmount || isNaN(officialAmount) || officialAmount <= 0 || !isFinite(officialAmount)) {
      throw new AppError(
        400,
        ErrorCodes.VALIDATION_ERROR,
        "Cohort tuition fee must be strictly positive and greater than 0."
      );
    }

    // Resolve customer email if not supplied
    let resolvedEmail = customerEmail;
    if (!resolvedEmail && targetUserId) {
      const uRes = await pool.query(`SELECT email FROM users WHERE id = $1`, [targetUserId]);
      resolvedEmail = uRes.rows[0]?.email;
    }
    if (!resolvedEmail && applicationId) {
      const aRes = await pool.query(`SELECT email FROM applications WHERE id = $1`, [applicationId]);
      resolvedEmail = aRes.rows[0]?.email;
    }

    // 3. Check for existing pending payment to prevent duplicate intents
    let existingPayment = null;
    if (targetUserId) {
      const existingPayRes = await pool.query(
        `SELECT id, enrollment_id, user_id, amount, currency, status, provider, internal_reference, provider_order_id 
         FROM payments 
         WHERE user_id = $1 AND cohort_id = $2 AND status = 'PENDING'
         ORDER BY created_at DESC LIMIT 1`,
        [targetUserId, targetCohortId]
      );
      if (existingPayRes.rows.length > 0) {
        existingPayment = existingPayRes.rows[0];
      }
    }
    if (!existingPayment && applicationId) {
      const existingAppPayRes = await pool.query(
        `SELECT id, enrollment_id, user_id, amount, currency, status, provider, internal_reference, provider_order_id 
         FROM payments 
         WHERE application_id = $1 AND status = 'PENDING'
         ORDER BY created_at DESC LIMIT 1`,
        [applicationId]
      );
      if (existingAppPayRes.rows.length > 0) {
        existingPayment = existingAppPayRes.rows[0];
      }
    }

    const selectedProvider = this.getProvider(selectedProviderName);

    if (existingPayment) {
      const p = existingPayment;

      // ALWAYS generate a fresh merchant reference for each checkout attempt.
      // Payment providers like Pay'm strictly reject duplicate or already-used reference IDs ("Code de référence non valide").
      const cleanPaymentId = p.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
      const freshInternalRef = `ilsi_${Date.now()}_${cleanPaymentId}_${crypto.randomBytes(3).toString("hex")}`;

      // Archive previous references so webhooks or late callbacks on previous attempts can still be matched
      const existingMeta = (typeof p.metadata === "object" && p.metadata !== null) ? p.metadata : {};
      const prevRefs = Array.isArray(existingMeta.previous_references) ? [...existingMeta.previous_references] : [];
      if (p.internal_reference && !prevRefs.includes(p.internal_reference)) {
        prevRefs.push(p.internal_reference);
      }
      const prevOrders = Array.isArray(existingMeta.previous_order_ids) ? [...existingMeta.previous_order_ids] : [];
      if (p.provider_order_id && !prevOrders.includes(p.provider_order_id)) {
        prevOrders.push(p.provider_order_id);
      }

      const updatedMeta = {
        ...existingMeta,
        previous_references: prevRefs,
        previous_order_ids: prevOrders,
        lastAttemptAt: new Date().toISOString(),
        paymentMethod: paymMethod || existingMeta.paymentMethod,
        phoneNumber: phoneNumber || existingMeta.phoneNumber,
      };

      // Update provider, currency, internal_reference and metadata on existing pending payment
      await pool.query(
        `UPDATE payments 
         SET provider = $1, currency = $2, internal_reference = $3, metadata = $4, updated_at = NOW()
         WHERE id = $5`,
        [selectedProviderName, selectedCurrency, freshInternalRef, JSON.stringify(updatedMeta), p.id]
      );

      const session = await selectedProvider.createCheckoutSession({
        paymentId: p.id,
        enrollmentId: p.enrollment_id || enrollmentId,
        cohortId: targetCohortId,
        userId: p.user_id || targetUserId,
        applicationId: applicationId,
        customerEmail: resolvedEmail,
        cohortName: resolvedCohortName,
        amount: officialAmount,
        currency: selectedCurrency,
        metadata: {
          merchantReference: freshInternalRef,
          paymentMethod: paymMethod,
          phoneNumber,
        },
      });

      const effectiveInternalRef = session.merchantReference || freshInternalRef;
      if (session?.sessionId || session?.merchantReference) {
        await pool.query(
          `UPDATE payments 
           SET provider_order_id = COALESCE($1, provider_order_id),
               internal_reference = $2
           WHERE id = $3`,
          [session.sessionId || null, effectiveInternalRef, p.id]
        );
      }

      return {
        paymentId: p.id,
        enrollmentId: p.enrollment_id || enrollmentId,
        amount: officialAmount,
        currency: selectedCurrency,
        cohortId: targetCohortId,
        status: p.status,
        checkoutUrl: session.checkoutUrl,
        sessionId: session.sessionId || p.provider_order_id,
        internalReference: effectiveInternalRef,
        provider: selectedProviderName,
        instructions: session.instructions,
        isUssd: session.isUssd,
      };
    }

    // 4. Generate unique internal reference and record pending payment
    const internalReference = `ilsi_pay_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

    const insertRes = await pool.query(
      `INSERT INTO payments (
         user_id, enrollment_id, application_id, cohort_id,
         amount, currency, status, provider, type, internal_reference, purpose, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, 'COHORT_FEE', $8, 'course_payment', $9)
       RETURNING id, enrollment_id, amount, currency, status, internal_reference, provider`,
      [
        targetUserId || null,
        enrollmentId || null,
        applicationId || null,
        targetCohortId,
        officialAmount,
        selectedCurrency,
        selectedProviderName,
        internalReference,
        JSON.stringify({
          cohortName: resolvedCohortName,
          paymMethod: paymMethod || null,
          phoneNumber: phoneNumber || null,
        }),
      ]
    );

    const payment = insertRes.rows[0];

    // 5. Generate provider checkout session
    const checkoutSession = await selectedProvider.createCheckoutSession({
      paymentId: payment.id,
      enrollmentId: payment.enrollment_id,
      cohortId: targetCohortId,
      userId: targetUserId,
      applicationId,
      customerEmail: resolvedEmail,
      cohortName: resolvedCohortName,
      amount: officialAmount,
      currency: selectedCurrency,
      metadata: {
        merchantReference: internalReference,
        paymentMethod: paymMethod,
        phoneNumber,
      },
    });

    const effectiveNewRef = checkoutSession.merchantReference || internalReference;
    if (checkoutSession?.sessionId || checkoutSession?.merchantReference) {
      await pool.query(
        `UPDATE payments 
         SET provider_order_id = COALESCE($1, provider_order_id),
             internal_reference = $2
         WHERE id = $3`,
        [checkoutSession.sessionId || null, effectiveNewRef, payment.id]
      );
    }

    return {
      paymentId: payment.id,
      enrollmentId: payment.enrollment_id,
      amount: Number(payment.amount),
      currency: payment.currency,
      cohortId: targetCohortId,
      status: payment.status,
      checkoutUrl: checkoutSession.checkoutUrl,
      sessionId: checkoutSession.sessionId,
      internalReference: effectiveNewRef,
      provider: selectedProviderName,
      instructions: checkoutSession.instructions,
      isUssd: checkoutSession.isUssd,
    };
  }

  /**
   * Verifies payment server-side and automatically updates enrollment to ACTIVE & PAID.
   * Includes anti-tampering amount and currency validation.
   */
  static async verifyPayment(
    paymentId: string,
    providerPaymentId?: string,
    options?: { expectedAmount?: number; expectedCurrency?: string; providerOrderId?: string }
  ) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Fetch payment with row lock to avoid race conditions
      const payRes = await client.query(
        `SELECT id, user_id, enrollment_id, application_id, cohort_id, amount, currency, status, provider, internal_reference, provider_order_id, metadata 
         FROM payments 
         WHERE id::text = $1 
            OR internal_reference = $1 
            OR provider_order_id = $1
            OR (metadata IS NOT NULL AND metadata->'previous_references' ? $1)
            OR (metadata IS NOT NULL AND metadata->'previous_order_ids' ? $1)
         FOR UPDATE`,
        [paymentId]
      );

      if (payRes.rows.length === 0) {
        throw new AppError(404, ErrorCodes.VALIDATION_ERROR, "Payment record not found");
      }

      const payment = payRes.rows[0];
      if (payment.status === "PAID") {
        await client.query("COMMIT");
        return { status: "PAID", message: "Payment already verified" };
      }

      // 2. Anti-tampering checks: verify amount is strictly positive and matches record
      const officialAmount = Number(payment.amount);
      if (!officialAmount || isNaN(officialAmount) || officialAmount <= 0 || !isFinite(officialAmount)) {
        throw new AppError(
          400,
          "INVALID_PAYMENT_AMOUNT",
          "Payment record has invalid or non-positive amount. Cannot verify payment."
        );
      }

      if (options?.expectedAmount !== undefined && options?.expectedCurrency !== "HTG") {
        if (Math.abs(Number(payment.amount) - options.expectedAmount) > 0.05) {
          throw new AppError(
            400,
            "TAMPERED_PAYMENT",
            `Payment amount mismatch: expected ${payment.amount}, received ${options.expectedAmount}`
          );
        }
      }

      if (options?.expectedCurrency && options.expectedCurrency !== "HTG") {
        if (payment.currency.toUpperCase() !== options.expectedCurrency.toUpperCase()) {
          throw new AppError(
            400,
            "TAMPERED_PAYMENT",
            `Payment currency mismatch: expected ${payment.currency}, received ${options.expectedCurrency}`
          );
        }
      }

      const resolvedProviderTx = providerPaymentId || payment.provider_order_id || `tx_${Date.now()}`;

      // 3. Update payment record to PAID
      await client.query(
        `UPDATE payments 
         SET status = 'PAID',
             provider_payment_id = $1,
             provider_order_id = COALESCE($2, provider_order_id),
             paid_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [resolvedProviderTx, options?.providerOrderId || null, payment.id]
      );

      let effectiveUserId = payment.user_id;
      let effectiveEnrollmentId = payment.enrollment_id;

      // 4. Handle Application & Student User Activation
      if (payment.application_id) {
        const appRes = await client.query(
          `SELECT id, cohort_id, email, first_name, last_name, phone, country, city 
           FROM applications WHERE id = $1`,
          [payment.application_id]
        );

        if (appRes.rows.length > 0) {
          const app = appRes.rows[0];
          const targetCohort = payment.cohort_id || app.cohort_id;

          if (!effectiveUserId) {
            const userRes = await client.query(`SELECT id FROM users WHERE email = $1`, [app.email.toLowerCase()]);
            if (userRes.rows.length > 0) {
              effectiveUserId = userRes.rows[0].id;
            } else {
              try {
                const tempPass = `ILSI_${Math.random().toString(36).substring(2, 8)}!`;
                const newUser = await auth.api.signUpEmail({
                  body: {
                    email: app.email.toLowerCase(),
                    password: tempPass,
                    name: `${app.first_name} ${app.last_name}`,
                  },
                });
                if (newUser?.user) {
                  effectiveUserId = newUser.user.id;
                  await client.query(`UPDATE users SET role = 'PARTICIPANT', first_login = TRUE WHERE id = $1`, [effectiveUserId]);
                  await client.query(
                    `INSERT INTO profiles (user_id, first_name, last_name, phone, country, city, onboarding_completed)
                     VALUES ($1, $2, $3, $4, $5, $6, FALSE)
                     ON CONFLICT (user_id) DO NOTHING`,
                    [effectiveUserId, app.first_name, app.last_name, app.phone, app.country, app.city]
                  );
                }
              } catch (signupErr: any) {
                console.warn("User auto-creation during payment verification note:", signupErr.message);
              }
            }
          }

          // Link user to payment
          if (effectiveUserId) {
            await client.query(`UPDATE payments SET user_id = $1 WHERE id = $2`, [effectiveUserId, payment.id]);
          }

          // Ensure enrollment exists and is marked ACTIVE and PAID exactly once
          if (effectiveUserId && targetCohort) {
            const enrollUpsert = await client.query(
              `INSERT INTO enrollments (user_id, cohort_id, status, payment_status, enrolled_at)
               VALUES ($1, $2, 'ACTIVE', 'PAID', NOW())
               ON CONFLICT (user_id, cohort_id) DO UPDATE SET
                 status = 'ACTIVE',
                 payment_status = 'PAID',
                 updated_at = NOW()
               RETURNING id`,
              [effectiveUserId, targetCohort]
            );
            if (enrollUpsert.rows.length > 0) {
              effectiveEnrollmentId = enrollUpsert.rows[0].id;
              await client.query(`UPDATE payments SET enrollment_id = $1 WHERE id = $2`, [effectiveEnrollmentId, payment.id]);
            }
          }

          // Update application status
          await client.query(
            `UPDATE applications 
             SET payment_status = 'PAID', status = 'ENROLLED', updated_at = NOW() 
             WHERE id = $1`,
            [payment.application_id]
          );
        }
      }

      // 5. If enrollment is directly linked or user_id + cohort_id exist
      if (effectiveEnrollmentId) {
        await client.query(
          `UPDATE enrollments 
           SET payment_status = 'PAID',
               status = 'ACTIVE',
               updated_at = NOW()
           WHERE id = $1`,
          [effectiveEnrollmentId]
        );
      } else if (effectiveUserId && payment.cohort_id) {
        await client.query(
          `UPDATE enrollments 
           SET payment_status = 'PAID',
               status = 'ACTIVE',
               updated_at = NOW()
           WHERE user_id = $1 AND cohort_id = $2`,
          [effectiveUserId, payment.cohort_id]
        );
      }

      await client.query("COMMIT");

      // Notify Student and Admins
      if (effectiveUserId) {
        void NotificationService.create({
          userId: effectiveUserId,
          type: "PAYMENT",
          titleEn: "Payment Verified",
          titleFr: "Paiement vérifié",
          bodyEn: `Your payment of ${payment.amount} ${payment.currency} has been confirmed. Your cohort access is now active!`,
          bodyFr: `Votre paiement de ${payment.amount} ${payment.currency} a été confirmé. Votre accès à la cohorte est actif !`,
        });
      }

      void NotificationService.notifyAdmins({
        type: "PAYMENT",
        titleEn: "Enrollment Fee Received",
        titleFr: "Frais d'inscription reçus",
        bodyEn: `Received ${payment.amount} ${payment.currency} for cohort enrollment (${payment.provider}).`,
        bodyFr: `Paiement de ${payment.amount} ${payment.currency} reçu pour une inscription (${payment.provider}).`,
      });

      return { status: "PAID", message: "Payment verified successfully. Cohort access granted." };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Unified authoritative verification for PayPal, Pay'm, and Stripe
   */
  static async verifyProviderPayment({
    provider,
    paymentId,
    orderId,
    referenceId,
    transactionId,
  }: {
    provider: string;
    paymentId?: string;
    orderId?: string;
    referenceId?: string;
    transactionId?: string;
  }) {
    const providerName = PaymentProviderRegistry.normalizeProviderName(provider || "PAYPAL");
    const providerInstance = this.getProvider(providerName);

    // Find target payment record
    const lookupKey = paymentId || referenceId || orderId || transactionId;
    if (!lookupKey) {
      throw new AppError(400, ErrorCodes.VALIDATION_ERROR, "Payment identifier (paymentId, orderId, or referenceId) is required.");
    }

    const payRes = await pool.query(
      `SELECT id, application_id, enrollment_id, user_id, amount, currency, status, provider, internal_reference, provider_order_id, provider_payment_id, metadata
       FROM payments
       WHERE id::text = $1 
          OR internal_reference = $1 
          OR provider_order_id = $1 
          OR provider_payment_id = $1
          OR (metadata IS NOT NULL AND metadata->'previous_references' ? $1)
          OR (metadata IS NOT NULL AND metadata->'previous_order_ids' ? $1)
       LIMIT 1`,
      [lookupKey]
    );

    if (payRes.rows.length === 0) {
      throw new AppError(404, ErrorCodes.RESOURCE_NOT_FOUND, "Payment record not found for verification.");
    }

    const record = payRes.rows[0];
    if (record.status === "PAID") {
      return {
        status: "PAID",
        message: "Payment was already verified.",
        applicationId: record.application_id,
        enrollmentId: record.enrollment_id,
        userId: record.user_id,
      };
    }

    // Call provider verification
    const targetExternalId = orderId || transactionId || record.provider_order_id || record.provider_payment_id;
    const verification = await providerInstance.verifyPayment(record.id, targetExternalId, {
      expectedAmount: Number(record.amount),
      expectedCurrency: record.currency,
      merchantReference: record.internal_reference,
    });

    if (verification.status === "PAID") {
      // Security guard: Ensure returned amount is positive
      if (verification.amount !== undefined && (isNaN(verification.amount) || verification.amount <= 0)) {
        throw new AppError(400, "TAMPERED_PAYMENT", "Provider returned a non-positive payment amount.");
      }

      // Replay prevention: verify this external ID is not attributed to another payment
      const replayCheck = await pool.query(
        `SELECT id FROM payments WHERE provider_payment_id = $1 AND id != $2`,
        [verification.providerPaymentId, record.id]
      );
      if (replayCheck.rows.length > 0) {
        throw new AppError(409, "REPLAY_DETECTED", "This provider transaction has already been credited to another payment.");
      }

      const verified = await this.verifyPayment(record.id, verification.providerPaymentId, {
        expectedAmount: verification.amount,
        expectedCurrency: verification.currency,
        providerOrderId: orderId || record.provider_order_id,
      });

      return {
        ...verified,
        applicationId: record.application_id,
        enrollmentId: record.enrollment_id,
        userId: record.user_id,
      };
    }

    return {
      status: verification.status || "PENDING",
      message: "Payment verification has not completed yet with provider.",
      applicationId: record.application_id,
      enrollmentId: record.enrollment_id,
      userId: record.user_id,
    };
  }

  /**
   * Cryptographically verifies Stripe checkout return session directly against Stripe's API.
   * Kept fully intact for Stripe verification when enabled or for legacy transactions.
   */
  static async verifySessionPayment(sessionId: string, clientPaymentId?: string) {
    const provider = this.getProvider("STRIPE") as StripePaymentProvider;
    if (!provider || typeof provider.retrieveSession !== "function") {
      throw new AppError(500, "PROVIDER_ERROR", "Stripe provider is not configured for session verification.");
    }

    const session = await provider.retrieveSession(sessionId);
    if (!session) {
      throw new AppError(404, ErrorCodes.RESOURCE_NOT_FOUND, "Stripe checkout session not found or invalid.");
    }

    if (session.payment_status !== "paid") {
      return {
        status: "PENDING",
        message: "Payment on Stripe has not been completed.",
      };
    }

    const targetPaymentId =
      session.metadata?.paymentId || session.client_reference_id || clientPaymentId;

    if (!targetPaymentId) {
      throw new AppError(400, ErrorCodes.VALIDATION_ERROR, "Cannot identify payment reference from checkout session.");
    }

    // Anti-tampering: if client supplied paymentId, verify it matches Stripe session metadata
    if (clientPaymentId && session.metadata?.paymentId && clientPaymentId !== session.metadata.paymentId) {
      throw new AppError(403, ErrorCodes.FORBIDDEN, "Security error: Payment reference mismatch.");
    }

    // Anti-replay: verify this Stripe session or payment_intent has not already been used for another payment record
    const providerTxId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || session.id;

    const replayCheck = await pool.query(
      `SELECT id FROM payments WHERE provider_payment_id = $1 AND id != $2`,
      [providerTxId, targetPaymentId]
    );
    if (replayCheck.rows.length > 0) {
      throw new AppError(409, "REPLAY_DETECTED", "This Stripe payment was already attributed to another transaction.");
    }

    // Call verifyPayment with amount & currency check
    const expectedAmount = session.amount_total ? session.amount_total / 100 : undefined;
    const expectedCurrency = session.currency ? session.currency.toUpperCase() : undefined;

    return await this.verifyPayment(targetPaymentId, providerTxId, {
      expectedAmount,
      expectedCurrency,
    });
  }

  /**
   * Records a manual payment for a participant (Special case: First cohort or offline payments)
   */
  static async recordManualPayment({
    enrollmentId,
    amount,
    currency = "USD",
    notes,
  }: {
    enrollmentId: string;
    amount?: number;
    currency?: string;
    notes?: string;
  }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Fetch enrollment
      const enrollRes = await client.query(
        `SELECT e.id, e.user_id, e.cohort_id, c.fee_amount, c.fee_currency
         FROM enrollments e
         JOIN cohorts c ON c.id = e.cohort_id
         WHERE e.id = $1`,
        [enrollmentId]
      );

      if (enrollRes.rows.length === 0) {
        throw new AppError(404, ErrorCodes.ENROLLMENT_NOT_FOUND, "Enrollment not found");
      }

      const en = enrollRes.rows[0];
      const finalAmount = amount !== undefined ? amount : (Number(en.fee_amount) || 0);
      const finalCurrency = currency || en.fee_currency || "USD";

      // 2. Insert or update payment record as PAID
      const payRes = await client.query(
        `INSERT INTO payments (
           user_id, enrollment_id, cohort_id, amount, currency,
           provider, provider_payment_id, status, type, paid_at, metadata, purpose
         )
         VALUES ($1, $2, $3, $4, $5, 'MANUAL', $6, 'PAID', 'COHORT_FEE', NOW(), $7, 'course_payment')
         RETURNING *`,
        [
          en.user_id,
          en.id,
          en.cohort_id,
          finalAmount,
          finalCurrency,
          `manual_${Date.now()}`,
          JSON.stringify({ notes: notes || "First-cohort manual payment", manual: true }),
        ]
      );

      // 3. Activate enrollment
      await client.query(
        `UPDATE enrollments 
         SET status = 'ACTIVE',
             payment_status = 'PAID',
             updated_at = NOW()
         WHERE id = $1`,
        [enrollmentId]
      );

      await client.query("COMMIT");
      return {
        payment: payRes.rows[0],
        enrollmentStatus: "ACTIVE",
        paymentStatus: "PAID",
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Idempotent Webhook Event Processor.
   * Guarantees that duplicate webhook deliveries from PayPal, Pay'm, or Stripe
   * will never create duplicate payments, enrollments, or access grants.
   */
  static async handleWebhookEvent({
    provider = "STRIPE",
    eventId,
    eventType,
    payload,
    status = "PAID",
  }: {
    provider?: string;
    eventId: string;
    eventType: string;
    payload: any;
    status?: string;
  }) {
    // 1. Check if event was already processed
    const existing = await pool.query(
      `SELECT id, created_at FROM processed_webhook_events WHERE event_id = $1`,
      [eventId]
    );

    if (existing.rows.length > 0) {
      return {
        alreadyProcessed: true,
        message: "Webhook event already processed (idempotent ignore).",
        eventId,
      };
    }

    // 2. Record event in idempotency table
    await pool.query(
      `INSERT INTO processed_webhook_events (provider, event_id, event_type, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING`,
      [provider, eventId, eventType, JSON.stringify(payload)]
    );

    // 3. Process payment event (Cohort Enrollment or Donation)
    const providerTransactionId =
      payload.transactionId ||
      payload.data?.object?.id ||
      payload.transaction?.transaction_id ||
      payload.resource?.id ||
      eventId;

    const isDonation =
      payload.data?.object?.metadata?.type === "DONATION" ||
      payload.resource?.custom_id?.startsWith?.("don_") ||
      Boolean(payload.data?.object?.metadata?.donationId);

    if (isDonation) {
      const donationId =
        payload.data?.object?.metadata?.donationId ||
        payload.data?.object?.client_reference_id ||
        payload.resource?.custom_id;

      if (donationId && status === "PAID") {
        await DonationService.completeDonationFromWebhook({
          donationId,
          sessionId: payload.data?.object?.id?.startsWith("cs_") ? payload.data?.object?.id : undefined,
          providerPaymentId: providerTransactionId,
          amount: payload.data?.object?.amount_total ? payload.data?.object?.amount_total / 100 : undefined,
          currency: payload.data?.object?.currency ? payload.data?.object?.currency.toUpperCase() : undefined,
        });
      }
    } else {
      const paymentId =
        payload.paymentId ||
        payload.transaction?.reference_id ||
        payload.transaction?.refference_id ||
        payload.data?.object?.metadata?.paymentId ||
        payload.data?.object?.client_reference_id ||
        payload.resource?.custom_id;

      // CRITICAL SECURITY ENFORCEMENT:
      // NEVER mark a cohort tuition payment as PAID unless the provider webhook has
      // explicitly verified that the transaction succeeded and funds were settled!
      // Events like 'transaction.created' or pending/failed/voided events must NEVER activate enrollment.
      if (paymentId && status === "PAID") {
        await this.verifyPayment(paymentId, providerTransactionId);
      } else if (paymentId) {
        console.log(
          `[PaymentService.handleWebhookEvent] Recorded webhook event ${eventType} for payment ${paymentId} with status '${status}'. Payment remains pending.`
        );
      }
    }

    return {
      alreadyProcessed: false,
      message: "Webhook event processed successfully.",
      eventId,
    };
  }
}
