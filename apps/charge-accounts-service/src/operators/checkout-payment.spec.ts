import { ConfigService } from '@nestjs/config'
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException, ValidationPipe } from '@nestjs/common'
import axios from 'axios'
import { applyCheckoutPayment } from './checkout-payment'
import { ChargeCheckoutWebhookEvent } from './interfaces/charge-checkout-webhook-event.interface'

jest.mock('axios')

describe('Operator checkout callback', () => {
  const sessionId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
  const webhookUrl = 'https://api.fuse.io/accounts/v1/operators/checkout/webhook'
  const event = { sessionId, paymentStatus: 'paid', totalAmount: '100.0' }
  const checkout = { _id: 'local-checkout', sessionId, ownerId: 'owner', amount: 100, webhookUrl, paymentStatus: 'unpaid' }
  const providerPayment = {
    _id: sessionId,
    paymentStatus: 'paid',
    status: 'completed',
    totalAmount: '100.00',
    webhookUrl,
    lineItems: [{ currency: 'usd', unitAmount: '100', quantity: '1' }]
  }
  const config = new ConfigService({ CHARGE_PAYMENTS_API_URL: 'https://payments.example.com', CHARGE_PAYMENTS_API_KEY: 'test-key' })
  const findOne = jest.fn()
  const updateCheckout = jest.fn()
  const updateWallet = jest.fn()
  const session = { testSession: true }
  const transaction = jest.fn()
  const checkouts = { findOne, updateOne: updateCheckout, db: { transaction } } as any
  const wallets = { updateOne: updateWallet } as any
  const get = axios.get as jest.Mock

  beforeEach(() => {
    jest.resetAllMocks()
    findOne.mockResolvedValue(checkout)
    get.mockResolvedValue({ data: providerPayment })
    transaction.mockImplementation(async callback => callback(session))
    updateCheckout.mockResolvedValue({ matchedCount: 1 })
    updateWallet.mockResolvedValue({ matchedCount: 1 })
  })

  it('rejects a MongoDB query object and non-paid notifications before lookup', async () => {
    await expect(applyCheckoutPayment({ ...event, sessionId: { $ne: null } } as any, checkouts, wallets, config)).rejects.toBeInstanceOf(BadRequestException)
    await expect(applyCheckoutPayment({ ...event, paymentStatus: 'refunded' }, checkouts, wallets, config)).rejects.toBeInstanceOf(BadRequestException)
    expect(findOne).not.toHaveBeenCalled()
  })

  it('validates the Charge sender payload including its existing optional fields', async () => {
    const pipe = new ValidationPipe({ transform: true })
    const metadata = { type: 'body' as const, metatype: ChargeCheckoutWebhookEvent }
    await expect(pipe.transform({ ...event, paymentAddress: 'example', webhookTag: 'test' }, metadata)).resolves.toMatchObject(event)
    await expect(pipe.transform({ ...event, totalAmount: { $gt: 0 } }, metadata)).rejects.toBeInstanceOf(BadRequestException)
  })

  it('does not query the provider for unknown sessions or invalid amounts', async () => {
    await expect(applyCheckoutPayment({ ...event, totalAmount: '1' }, checkouts, wallets, config)).rejects.toBeInstanceOf(ForbiddenException)
    findOne.mockResolvedValue(null)
    await expect(applyCheckoutPayment(event, checkouts, wallets, config)).rejects.toBeInstanceOf(NotFoundException)
    expect(get).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
  })

  it.each([
    { paymentStatus: 'unpaid' },
    { status: 'open' },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb' },
    { totalAmount: '1' },
    { webhookUrl: 'https://other.example.com' },
    { lineItems: [{ currency: 'eur', unitAmount: '100', quantity: '1' }] },
    { lineItems: [{ currency: 'usd', unitAmount: '1', quantity: '1' }] },
    { lineItems: [] }
  ])('does not mutate the database when provider response differs: %j', async override => {
    get.mockResolvedValue({ data: { ...providerPayment, ...override } })
    await expect(applyCheckoutPayment(event, checkouts, wallets, config)).rejects.toBeInstanceOf(ForbiddenException)
    expect(transaction).not.toHaveBeenCalled()
    expect(updateWallet).not.toHaveBeenCalled()
  })

  it('fails closed on provider errors without leaking credentials', async () => {
    get.mockRejectedValue(new Error('test-key'))
    await expect(applyCheckoutPayment(event, checkouts, wallets, config)).rejects.toThrow('Charge payment verification is unavailable')
    expect(transaction).not.toHaveBeenCalled()
  })

  it('fails closed without provider configuration', async () => {
    await expect(applyCheckoutPayment(event, checkouts, wallets, new ConfigService({ CHARGE_PAYMENTS_API_URL: 'http://example.com' }))).rejects.toBeInstanceOf(ServiceUnavailableException)
    expect(get).not.toHaveBeenCalled()
  })

  it('commits verified payment and wallet activation in the same transaction', async () => {
    await applyCheckoutPayment(event, checkouts, wallets, config)
    expect(get).toHaveBeenCalledWith(`https://payments.example.com/payments/checkout/${sessionId}/status`, expect.objectContaining({ params: { apiKey: 'test-key' }, timeout: 5000, maxRedirects: 0 }))
    expect(updateCheckout).toHaveBeenCalledWith({ _id: checkout._id, ownerId: checkout.ownerId, paymentStatus: 'unpaid' }, { $set: { status: 'completed', paymentStatus: 'paid' } }, { session })
    expect(updateWallet).toHaveBeenCalledWith({ ownerId: checkout.ownerId }, { $set: { isActivated: true } }, { session })
  })

  it('ignores a replay and a concurrent payment already committed by another callback', async () => {
    findOne.mockResolvedValueOnce({ ...checkout, paymentStatus: 'paid' })
    await applyCheckoutPayment(event, checkouts, wallets, config)
    expect(get).not.toHaveBeenCalled()
    updateCheckout.mockResolvedValue({ matchedCount: 0 })
    await applyCheckoutPayment(event, checkouts, wallets, config)
    expect(updateWallet).not.toHaveBeenCalled()
  })

  it('throws inside the transaction if the operator wallet is missing', async () => {
    updateWallet.mockResolvedValue({ matchedCount: 0 })
    await expect(applyCheckoutPayment(event, checkouts, wallets, config)).rejects.toBeInstanceOf(ConflictException)
    expect(transaction).toHaveBeenCalledTimes(1)
  })
})
