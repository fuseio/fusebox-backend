import { ConfigService } from '@nestjs/config'
import { Model } from 'mongoose'
import { UnsafeWebhookDestinationException } from '@app/common/services/webhook-destination'
import WebhookSendService from '@app/common/services/webhook-send.service'
import { MAX_RETRY_ATTEMPTS } from '@app/notifications-service/common/constants/webhook-event.constants'
import { WebhookEvent } from '@app/notifications-service/common/interfaces/webhook-event.interface'
import { BroadcasterService } from './broadcaster.service'

describe('BroadcasterService unsafe and removed webhook events', () => {
  const limit = jest.fn()
  const findOneAndUpdate = jest.fn()
  const findByIdAndUpdate = jest.fn()
  const updateOne = jest.fn()
  const model = {
    find: jest.fn(() => ({ populate: () => ({ sort: () => ({ limit }) }) })),
    findOneAndUpdate,
    findByIdAndUpdate,
    updateOne
  }
  const sendData = jest.fn()
  const service = new BroadcasterService(
    model as unknown as Model<WebhookEvent>,
    { get: () => ({ 1: 15000 }) } as unknown as ConfigService,
    { sendData } as unknown as WebhookSendService
  )
  const event = { _id: 'test', webhook: { webhookUrl: 'http://example.com' }, eventData: { txHash: 'test' }, numberOfTries: 0, retryAfter: new Date() }

  beforeEach(() => {
    jest.clearAllMocks()
    limit.mockResolvedValue([event])
    findOneAndUpdate.mockResolvedValue({ numberOfTries: 1 })
  })

  it('marks a destination blocked by SSRF protection as terminal without claiming delivery', async () => {
    sendData.mockRejectedValue(new UnsafeWebhookDestinationException())
    await service.processWebhookQueue()
    expect(findByIdAndUpdate).toHaveBeenCalledWith(event._id, expect.objectContaining({
      $set: expect.objectContaining({ numberOfTries: MAX_RETRY_ATTEMPTS })
    }))
    expect(findByIdAndUpdate.mock.calls[0][1].$set.success).toBeUndefined()
  })

  it('terminates events for deleted webhooks without sending them', async () => {
    limit.mockResolvedValue([{ ...event, webhook: null }])
    await service.processWebhookQueue()
    expect(sendData).not.toHaveBeenCalled()
    expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: event._id, success: false }), expect.objectContaining({
      $set: { numberOfTries: MAX_RETRY_ATTEMPTS }
    }))
  })

  it('does not send an event that was cancelled after the queue was read', async () => {
    findOneAndUpdate.mockResolvedValue(null)
    await service.processWebhookQueue()
    expect(sendData).not.toHaveBeenCalled()
  })
})
