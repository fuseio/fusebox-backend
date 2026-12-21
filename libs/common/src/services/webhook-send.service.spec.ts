import { HttpService } from '@nestjs/axios'
import { promises as dns } from 'node:dns'
import { of, throwError } from 'rxjs'
import WebhookSendService from './webhook-send.service'
import { UNSAFE_WEBHOOK_DESTINATION, UnsafeWebhookDestinationException } from './webhook-destination'

describe('WebhookSendService SSRF protection', () => {
  const request = jest.fn()
  const service = new WebhookSendService({ request } as unknown as HttpService)
  const event = { eventData: { txHash: 'test' }, webhook: { webhookUrl: 'https://accounts.solid.xyz/accounts/v1/webhooks/direct-deposit/shared' }, projectId: 'test', direction: 'incoming', addressType: 'Wallet-Address' }

  beforeEach(() => jest.resetAllMocks())
  afterEach(() => jest.restoreAllMocks())

  it('uses the guarded HTTP agents, disables redirects and implicit proxies, and preserves the payload', async () => {
    request.mockReturnValue(of({ status: 201 }))
    await expect(service.sendData(event)).resolves.toEqual({ status: 201 })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: event.webhook.webhookUrl,
      data: { txHash: 'test', projectId: 'test', direction: 'incoming', addressType: 'Wallet-Address' },
      maxRedirects: 0,
      proxy: false,
      httpAgent: expect.objectContaining({ keepAlive: true, options: expect.objectContaining({ timeout: 5000 }) }),
      httpsAgent: expect.objectContaining({ keepAlive: true, options: expect.objectContaining({ timeout: 5000 }) })
    }))
  })

  it('rejects a stored private URL before calling HTTP', async () => {
    await expect(service.sendData({ ...event, webhook: { webhookUrl: 'http://169.254.169.254' } })).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a private payment webhook passed by another caller', async () => {
    await expect(service.sendData(event, 'http://127.0.0.1')).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
    expect(request).not.toHaveBeenCalled()
  })

  it('reports a blocked DNS address as a terminal unsafe destination', async () => {
    request.mockReturnValue(throwError(() => Object.assign(new Error('blocked'), { code: UNSAFE_WEBHOOK_DESTINATION })))
    await expect(service.sendData(event)).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
  })

  it.each(['http:', 'https:'])('blocks the real Axios socket lookup for %s before connection', async protocol => {
    const lookup = jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as any)
    const realHttpService = new WebhookSendService(new HttpService())
    await expect(realHttpService.sendData(event, `${protocol}//metadata.google.internal`)).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
    expect(lookup).toHaveBeenCalledTimes(1)
  })
})
