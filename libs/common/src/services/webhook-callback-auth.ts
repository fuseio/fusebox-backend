import { createHmac, timingSafeEqual } from 'node:crypto'
import { ServiceUnavailableException } from '@nestjs/common'
import { UnsafeWebhookDestinationException } from './webhook-destination'

export const CALLBACK_TIMESTAMP_HEADER = 'x-fusebox-callback-timestamp'
export const CALLBACK_SIGNATURE_HEADER = 'x-fusebox-callback-signature'
export const CALLBACK_MAX_AGE_SECONDS = 300
export type CallbackPurpose = 'token-transfers' | 'paymaster-fund'

export function signCallback (secret: string, purpose: CallbackPurpose, timestamp: string, body: Buffer | string): string {
  return createHmac('sha256', secret).update(`${purpose}\n${timestamp}\n`).update(body).digest('hex')
}

export function verifyCallback (secret: string | undefined, purpose: CallbackPurpose, timestamp: unknown, signature: unknown, body: Buffer | undefined): boolean {
  if (!secret || typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) || !body) return false
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > CALLBACK_MAX_AGE_SECONDS) return false
  const expected = signCallback(secret, purpose, timestamp, body)
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
}

// Only the operator-managed webhook records can receive a signature, and only
// at their configured HTTPS destination. Customer-controlled URLs never get
// credentials, even when they point to the same callback endpoint.
export function getCallbackPurpose (url: string, webhook?: { _id?: unknown; projectId?: unknown }, projectId?: unknown): CallbackPurpose | undefined {
  const targets: Array<{ purpose: CallbackPurpose; id?: string; url?: string }> = [
    { purpose: 'token-transfers', id: process.env.INCOMING_TOKEN_TRANSFERS_WEBHOOK_ID, url: process.env.TOKEN_TRANSFERS_CALLBACK_URL },
    { purpose: 'paymaster-fund', id: process.env.PAYMASTER_FUNDER_WEBHOOK_ID, url: process.env.PAYMASTER_FUND_CALLBACK_URL }
  ]
  for (const target of targets) {
    const matchingId = Boolean(target.id && webhook?._id && String(webhook._id) === target.id)
    const matchingUrl = Boolean(target.url && url === target.url)
    if (!matchingId && !matchingUrl) continue
    if (!matchingId || !matchingUrl || !url.startsWith('https://') || !webhook?.projectId || String(webhook.projectId) !== String(projectId)) {
      throw new UnsafeWebhookDestinationException()
    }
    return target.purpose
  }
}

export function callbackHeaders (purpose: CallbackPurpose, body: string): Record<string, string> {
  const secret = process.env.WEBHOOK_CALLBACK_SIGNING_SECRET
  if (!secret) throw new ServiceUnavailableException('Webhook callback signing is not configured')
  const timestamp = String(Math.floor(Date.now() / 1000))
  return {
    [CALLBACK_TIMESTAMP_HEADER]: timestamp,
    [CALLBACK_SIGNATURE_HEADER]: signCallback(secret, purpose, timestamp, body)
  }
}
