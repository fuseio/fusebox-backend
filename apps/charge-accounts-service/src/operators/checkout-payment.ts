import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import axios from 'axios'
import { ethers } from 'ethers'
import { Model } from 'mongoose'
import { ChargeCheckoutPaymentStatus, ChargeCheckoutStatus } from './interfaces/charge-checkout.interface'
import { ChargeCheckoutWebhookEvent } from './interfaces/charge-checkout-webhook-event.interface'
import { OperatorCheckout } from './interfaces/operator-checkout.interface'
import { OperatorWallet } from './interfaces/operator-wallet.interface'

function matchesAmount (amount: unknown, expected: number): boolean {
  if (typeof amount !== 'string' || !/^\d{1,20}(?:\.\d{1,18})?$/.test(amount) || !Number.isSafeInteger(expected) || expected <= 0) return false
  return ethers.utils.parseEther(amount).eq(ethers.utils.parseEther(expected.toString()))
}

export async function applyCheckoutPayment (
  event: ChargeCheckoutWebhookEvent,
  checkouts: Model<OperatorCheckout>,
  wallets: Model<OperatorWallet>,
  config: ConfigService
): Promise<void> {
  if (typeof event.sessionId !== 'string' || !/^[a-f0-9]{24}$/i.test(event.sessionId) || event.paymentStatus !== ChargeCheckoutPaymentStatus.PAID) {
    throw new BadRequestException('Invalid checkout notification')
  }

  // The unsigned notification is only a hint to query the payment provider.
  const checkout = await checkouts.findOne({ sessionId: event.sessionId })
  if (!checkout) throw new NotFoundException('Checkout not found')
  if (checkout.paymentStatus === ChargeCheckoutPaymentStatus.PAID) return
  if (checkout.paymentStatus !== ChargeCheckoutPaymentStatus.UNPAID || !matchesAmount(event.totalAmount, checkout.amount)) {
    throw new ForbiddenException('Checkout payment does not match the saved session')
  }

  const apiUrl = config.get<string>('CHARGE_PAYMENTS_API_URL')
  const apiKey = config.get<string>('CHARGE_PAYMENTS_API_KEY')
  if (!apiUrl?.startsWith('https://') || !apiKey) throw new ServiceUnavailableException('Charge payment verification is not configured')

  let payment: any
  try {
    const response = await axios.get(`${apiUrl.replace(/\/$/, '')}/payments/checkout/${encodeURIComponent(checkout.sessionId)}/status`, {
      params: { apiKey },
      timeout: 5000,
      maxRedirects: 0,
      maxContentLength: 64 * 1024
    })
    payment = response.data
  } catch {
    // Axios errors may include the credential in the request configuration.
    throw new ServiceUnavailableException('Charge payment verification is unavailable')
  }

  const lineItem = payment?.lineItems?.[0]
  if (payment?._id !== checkout.sessionId || payment?.status !== ChargeCheckoutStatus.COMPLETED ||
      payment?.paymentStatus !== ChargeCheckoutPaymentStatus.PAID || !checkout.webhookUrl ||
      payment?.webhookUrl !== checkout.webhookUrl || !matchesAmount(payment?.totalAmount, checkout.amount) ||
      !Array.isArray(payment?.lineItems) || payment.lineItems.length !== 1 || lineItem?.currency !== 'usd' ||
      lineItem?.quantity !== '1' || !matchesAmount(lineItem?.unitAmount, checkout.amount)) {
    throw new ForbiddenException('Charge has not confirmed the expected payment')
  }

  // Both models share the accounts MongoDB connection. The conditional update
  // makes repeated and concurrent notifications harmless, while the transaction
  // prevents a paid checkout from being committed without activating its wallet.
  await checkouts.db.transaction(async session => {
    const result = await checkouts.updateOne({ _id: checkout._id, ownerId: checkout.ownerId, paymentStatus: ChargeCheckoutPaymentStatus.UNPAID }, {
      $set: { status: ChargeCheckoutStatus.COMPLETED, paymentStatus: ChargeCheckoutPaymentStatus.PAID }
    }, { session })
    if (!result.matchedCount) return

    const wallet = await wallets.updateOne({ ownerId: checkout.ownerId }, { $set: { isActivated: true } }, { session })
    if (!wallet.matchedCount) throw new ConflictException('Operator wallet not found')
  })
}
