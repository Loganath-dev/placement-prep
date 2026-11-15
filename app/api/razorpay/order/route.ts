import { NextResponse } from "next/server"
import { getActivePurchasePlan } from "@/lib/subscriptions/plans"
import { getRazorpayEnvOrNull } from "@/lib/env"
import { logger } from "@/lib/logger"
import { rateLimit } from "@/lib/rate-limit"
import { createClient } from "@/lib/supabase/server"
import { hasTrustedRequestOrigin } from "@/lib/security/request-origin"

/**
 * Creates a Razorpay order tied to the authenticated user.
 * The user ID is embedded in the `notes` field so the webhook can
 * activate premium server-side even if the client tab is closed.
 */
export async function POST(request: Request) {
  if (!hasTrustedRequestOrigin(request)) {
    return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 })
  }

  // Authenticate the caller.
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: "Not authenticated." }, { status: 401 })
  }

  const razorpay = getRazorpayEnvOrNull()
  if (!razorpay) {
    logger.error("Razorpay order configuration is incomplete", {
      operation: "razorpay.order.configuration",
      missing: [
        ...(!process.env.RAZORPAY_KEY_ID?.trim() ? ["RAZORPAY_KEY_ID"] : []),
        ...(!process.env.RAZORPAY_KEY_SECRET?.trim() ? ["RAZORPAY_KEY_SECRET"] : []),
      ],
    })
    return NextResponse.json(
      { error: "Online payments are temporarily unavailable. Please try again later.", errorCode: "RAZORPAY_NOT_CONFIGURED" },
      { status: 503 },
    )
  }
  const { keyId, keySecret } = razorpay

  const bodyValue: unknown = await request.json().catch(() => null)
  const planKey = bodyValue && typeof bodyValue === "object" && !Array.isArray(bodyValue)
    ? (bodyValue as { planKey?: unknown }).planKey
    : undefined
  const plan = getActivePurchasePlan(planKey)
  if (!plan) {
    return NextResponse.json({ error: "Choose a valid Premium plan." }, { status: 400 })
  }

  // 5 order attempts per user per hour.
  let allowed: boolean
  try {
    ;({ allowed } = await rateLimit(`order:${user.id}`, 5, 60 * 60 * 1000))
  } catch (error) {
    logger.error("Razorpay order rate limiter unavailable", {
      operation: "razorpay.order.rate_limit",
      errorName: error instanceof Error ? error.name : "UnknownError",
    })
    return NextResponse.json(
      { error: "Checkout is temporarily unavailable. Please retry shortly.", errorCode: "RATE_LIMIT_UNAVAILABLE" },
      { status: 503 },
    )
  }
  if (!allowed) {
    return NextResponse.json({ error: "Too many requests. Try again later." }, { status: 429 })
  }

  const receipt = `sb_${user.id.slice(0, 8)}_${Date.now()}`
  let response: Response
  try {
    response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
      },
      body: JSON.stringify({
        amount: plan.amountPaise,
        currency: "INR",
        receipt,
        notes: { user_id: user.id, plan_key: plan.planKey },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    })
  } catch (error) {
    logger.error("Razorpay order request failed", {
      operation: "razorpay.order.create",
      errorName: error instanceof Error ? error.name : "UnknownError",
    })
    return NextResponse.json(
      { error: "Razorpay could not be reached. Please retry checkout.", errorCode: "RAZORPAY_UNAVAILABLE" },
      { status: 502 },
    )
  }

  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const invalidCredentials = response.status === 401 || response.status === 403
    const rateLimited = response.status === 429
    logger.error("Razorpay rejected order creation", {
      operation: "razorpay.order.create",
      providerStatus: response.status,
      category: invalidCredentials ? "credentials" : rateLimited ? "rate_limit" : "provider_rejection",
    })
    return NextResponse.json(
      {
        error: invalidCredentials
          ? "Payment configuration was rejected. Please contact support."
          : rateLimited
            ? "Razorpay is receiving too many requests. Please retry shortly."
            : "Razorpay could not create the order. Please retry checkout.",
        errorCode: invalidCredentials
          ? "RAZORPAY_INVALID_CREDENTIALS"
          : rateLimited
            ? "RAZORPAY_RATE_LIMITED"
            : "RAZORPAY_ORDER_REJECTED",
      },
      { status: invalidCredentials ? 503 : rateLimited ? 503 : 502 },
    )
  }
  if (
    !data || typeof data.id !== "string" || !data.id.startsWith("order_") ||
    data.amount !== plan.amountPaise || data.currency !== "INR"
  ) {
    logger.error("Razorpay returned an invalid order response", { operation: "razorpay.order.response" })
    return NextResponse.json(
      { error: "The payment service returned an invalid order. Please retry later.", errorCode: "RAZORPAY_INVALID_ORDER" },
      { status: 502 },
    )
  }

  return NextResponse.json({
    keyId,
    orderId: data.id,
    amount: data.amount,
    currency: data.currency,
    planName: `StudyBench ${plan.name}`,
    planKey: plan.planKey,
  })
}
