import { ExecutionContext } from '@nestjs/common'
import { ApiKeysService } from '@app/api-service/api-keys/api-keys.service'
import { NotificationsService } from '@app/api-service/notifications/notifications.service'
import { IsApiKeyProjectMatchGuard } from './is-api-key-project-owner.guard'

jest.mock('@app/api-service/api-keys/api-keys.service', () => ({ ApiKeysService: class ApiKeysService {} }))
jest.mock('@app/api-service/notifications/notifications.service', () => ({ NotificationsService: class NotificationsService {} }))

describe('IsApiKeyProjectMatchGuard', () => {
  const ownProject = 'aaaaaaaaaaaaaaaaaaaaaaaa'
  const otherProject = 'bbbbbbbbbbbbbbbbbbbbbbbb'
  const webhookId = 'cccccccccccccccccccccccc'
  const findOne = jest.fn()
  const getWebhook = jest.fn()
  const guard = new IsApiKeyProjectMatchGuard(
    { findOne } as unknown as ApiKeysService,
    { getWebhook } as unknown as NotificationsService
  )

  function authorize (params = {}, body = {}) {
    const request = { params, body, query: { apiKey: 'test-key' } }
    const context = { switchToHttp: () => ({ getRequest: () => request }) } as ExecutionContext
    return guard.canActivate(context)
  }

  beforeEach(() => {
    jest.resetAllMocks()
    findOne.mockImplementation(async ({ projectId }) => projectId === ownProject ? { projectId } : null)
    getWebhook.mockResolvedValue({ projectId: otherProject })
  })

  it('rejects adding addresses to another project even with an injected own projectId', async () => {
    expect(await authorize({}, { webhookId, projectId: ownProject })).toBe(false)
    expect(getWebhook).toHaveBeenCalledWith(webhookId)
    expect(findOne).not.toHaveBeenCalled()
  })

  it('rejects a missing webhook even when the supplied projectId belongs to the caller', async () => {
    getWebhook.mockResolvedValue(null)
    expect(await authorize({}, { webhookId, projectId: ownProject })).toBe(false)
  })

  it('allows the existing Solid payload with its own webhookId and no projectId', async () => {
    getWebhook.mockResolvedValue({ projectId: ownProject })
    expect(await authorize({}, { webhookId })).toBe(true)
    expect(findOne).toHaveBeenCalledWith({ publicKey: 'test-key', projectId: ownProject })
  })

  it('rejects conflicting path and body webhook IDs', async () => {
    expect(await authorize({ webhookId }, { webhookId: 'dddddddddddddddddddddddd' })).toBe(false)
  })

  it('rejects another project without a supplied projectId', async () => {
    expect(await authorize({ webhookId })).toBe(false)
  })

  it('allows creation and listing with an owned project and no existing webhook', async () => {
    expect(await authorize({}, { projectId: ownProject })).toBe(true)
    expect(await authorize({ projectId: ownProject })).toBe(true)
    expect(getWebhook).not.toHaveBeenCalled()
  })
})
