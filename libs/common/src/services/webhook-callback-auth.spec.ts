import { Controller, ExecutionContext, INestApplication, Post, UnauthorizedException, UseGuards } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { PaymasterFundCallbackGuard, TokenTransfersCallbackGuard } from '../guards/webhook-callback.guard'
import { CALLBACK_SIGNATURE_HEADER, CALLBACK_TIMESTAMP_HEADER, callbackHeaders, getCallbackPurpose, signCallback } from './webhook-callback-auth'
import { UnsafeWebhookDestinationException } from './webhook-destination'

const secret = 'test-secret'
const walletUrl = 'https://api.fuse.io/api/v2/smart-wallets/token-transfers'
const paymasterUrl = 'https://accounts.fuse.io/accounts/v1/operators/webhook/fund'
const walletWebhook = { _id: 'wallet-hook', projectId: 'wallet-project' }
const fundWebhook = { _id: 'fund-hook', projectId: 'fund-project' }
const body = '{"to":"0x123","value":"42"}'
const handled = jest.fn()

@Controller()
class CallbackTestController {
  @Post('wallet')
  @UseGuards(TokenTransfersCallbackGuard)
  wallet () { handled('wallet') }

  @Post('fund')
  @UseGuards(PaymasterFundCallbackGuard)
  fund () { handled('fund') }
}

function context (headers: Record<string, unknown>, rawBody: Buffer | undefined = Buffer.from(body)): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => ({ headers, rawBody }) }) } as unknown as ExecutionContext
}

describe('first-party callback authentication', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      WEBHOOK_CALLBACK_SIGNING_SECRET: secret,
      INCOMING_TOKEN_TRANSFERS_WEBHOOK_ID: walletWebhook._id,
      TOKEN_TRANSFERS_CALLBACK_URL: walletUrl,
      PAYMASTER_FUNDER_WEBHOOK_ID: fundWebhook._id,
      PAYMASTER_FUND_CALLBACK_URL: paymasterUrl
    }
  })
  afterEach(() => { process.env = originalEnv })

  it('signs the configured webhook IDs and URLs only', () => {
    expect(getCallbackPurpose(walletUrl, walletWebhook, walletWebhook.projectId)).toBe('token-transfers')
    expect(getCallbackPurpose(paymasterUrl, fundWebhook, fundWebhook.projectId)).toBe('paymaster-fund')
    expect(getCallbackPurpose('https://customer.example/hook', { _id: 'customer', projectId: 'customer' }, 'customer')).toBeUndefined()
    expect(() => getCallbackPurpose(walletUrl, { _id: 'customer', projectId: 'customer' }, 'customer')).toThrow(UnsafeWebhookDestinationException)
    expect(() => getCallbackPurpose(walletUrl, undefined, walletWebhook.projectId)).toThrow(UnsafeWebhookDestinationException)
    expect(() => getCallbackPurpose(walletUrl, walletWebhook, 'different-project')).toThrow(UnsafeWebhookDestinationException)
    expect(() => getCallbackPurpose('https://attacker.example', walletWebhook, walletWebhook.projectId)).toThrow(UnsafeWebhookDestinationException)
    expect(() => getCallbackPurpose(`${walletUrl}?x=1`, walletWebhook, walletWebhook.projectId)).toThrow(UnsafeWebhookDestinationException)
  })

  it('accepts a signed request only for its intended callback', () => {
    const walletHeaders = callbackHeaders('token-transfers', body)
    const fundHeaders = callbackHeaders('paymaster-fund', body)
    expect(new TokenTransfersCallbackGuard().canActivate(context(walletHeaders))).toBe(true)
    expect(new PaymasterFundCallbackGuard().canActivate(context(fundHeaders))).toBe(true)
    expect(() => new PaymasterFundCallbackGuard().canActivate(context(walletHeaders))).toThrow(UnauthorizedException)
    expect(() => new TokenTransfersCallbackGuard().canActivate(context(fundHeaders))).toThrow(UnauthorizedException)
  })

  it('enforces signatures over real HTTP request bytes before calling either handler', async () => {
    const module = await Test.createTestingModule({ controllers: [CallbackTestController] }).compile()
    const app: INestApplication = module.createNestApplication({ rawBody: true })
    await app.init()
    handled.mockClear()
    try {
      const headers = callbackHeaders('token-transfers', body)
      const fundHeaders = callbackHeaders('paymaster-fund', body)
      await request(app.getHttpServer()).post('/wallet').type('json').send(body).expect(401)
      await request(app.getHttpServer()).post('/wallet').set(headers).type('json').send(body + ' ').expect(401)
      await request(app.getHttpServer()).post('/fund').set(headers).type('json').send(body).expect(401)
      expect(handled).not.toHaveBeenCalled()
      await request(app.getHttpServer()).post('/wallet').set(headers).type('json').send(body).expect(201)
      await request(app.getHttpServer()).post('/fund').set(fundHeaders).type('json').send(body).expect(201)
      expect(handled.mock.calls).toEqual([['wallet'], ['fund']])
    } finally {
      await app.close()
    }
  })

  it('rejects missing, invalid, expired or future signatures and modified bodies', () => {
    const guard = new TokenTransfersCallbackGuard()
    const headers = callbackHeaders('token-transfers', body)
    expect(() => guard.canActivate(context({}))).toThrow(UnauthorizedException)
    expect(() => guard.canActivate(context({ ...headers, [CALLBACK_SIGNATURE_HEADER]: 'bad' }))).toThrow(UnauthorizedException)
    expect(() => guard.canActivate(context({ ...headers, [CALLBACK_SIGNATURE_HEADER]: '0'.repeat(64) }))).toThrow(UnauthorizedException)
    expect(() => guard.canActivate(context(headers, Buffer.from(body + ' ')))).toThrow(UnauthorizedException)
    for (const offset of [-301, 301]) {
      const timestamp = String(Math.floor(Date.now() / 1000) + offset)
      const stale = { [CALLBACK_TIMESTAMP_HEADER]: timestamp, [CALLBACK_SIGNATURE_HEADER]: signCallback(secret, 'token-transfers', timestamp, body) }
      expect(() => guard.canActivate(context(stale))).toThrow(UnauthorizedException)
    }
    delete process.env.WEBHOOK_CALLBACK_SIGNING_SECRET
    expect(() => guard.canActivate(context(headers))).toThrow(UnauthorizedException)
    expect(() => callbackHeaders('token-transfers', body)).toThrow('not configured')
  })
})
