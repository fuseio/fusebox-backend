import { ApiKeysService } from './api-keys.service'

jest.mock('apps/charge-api-service/src/api-keys/api-keys.constants', () => ({ apiKeyModelString: 'API_KEY_MODEL' }), { virtual: true })
jest.mock('@app/api-service/studio-legacy-jwt/studio-legacy-jwt.service', () => ({ StudioLegacyJwtService: class {} }))

describe('Initial project keys', () => {
  it('uses the same unique document ID and insert-only keys on every retry', async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true })
    const service = new ApiKeysService({ updateOne } as any, {} as any)
    const projectId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
    await service.initializeProjectKeys(projectId)
    await service.initializeProjectKeys(projectId)
    for (const call of updateOne.mock.calls) {
      expect(call).toEqual([
        { _id: projectId, projectId },
        { $setOnInsert: { publicKey: expect.stringMatching(/^pk_[\w-]+$/), sandboxKey: expect.stringMatching(/^pk_test_[\w-]+$/) } },
        { upsert: true, runValidators: true }
      ])
    }
  })
})
