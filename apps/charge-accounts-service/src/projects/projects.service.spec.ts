import { ProjectsService } from './projects.service'
import { callMSFunction } from '@app/common/utils/client-proxy'
import { Types } from 'mongoose'

jest.mock('@app/common/utils/client-proxy', () => ({ callMSFunction: jest.fn() }))

describe('Project creation credential initialization', () => {
  const id = new Types.ObjectId()
  const ownerId = new Types.ObjectId().toString()
  const dto = { ownerId, name: 'Test project', description: 'Test' }
  const project = { _id: id, ...dto, initialKeysPending: true }
  const create = jest.fn()
  const findById = jest.fn()
  const updateOne = jest.fn()
  const findByIdAndUpdate = jest.fn()
  const rpc = callMSFunction as jest.Mock
  const client = {} as any
  const service = new ProjectsService(client, { create, findById, updateOne, findByIdAndUpdate } as any, {} as any)

  beforeEach(() => {
    jest.resetAllMocks()
    create.mockResolvedValue(project)
    findById.mockReturnValue({ select: jest.fn().mockResolvedValue(project) })
    updateOne.mockResolvedValue({ modifiedCount: 1 })
    rpc.mockResolvedValue(true)
  })

  it('uses a server-generated ID and saves before requesting both keys', async () => {
    await service.create({ ...dto, _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', initialKeysPending: false } as any)
    expect(create).toHaveBeenCalledWith({ ...dto, initialKeysPending: true })
    expect(rpc).toHaveBeenCalledWith(client, 'initialize_project_keys', id.toString())
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(rpc.mock.invocationCallOrder[0])
  })

  it('never creates keys if the project write fails', async () => {
    create.mockRejectedValue(new Error('database unavailable'))
    await expect(service.create(dto)).rejects.toThrow('database unavailable')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('retains the pending marker on failed RPC and resumes on key lookup', async () => {
    rpc.mockRejectedValueOnce(new Error('connection lost'))
    await expect(service.create(dto)).rejects.toThrow('connection lost')
    expect(updateOne).not.toHaveBeenCalled()
    await service.getPublic(id.toString())
    expect(rpc).toHaveBeenNthCalledWith(2, client, 'initialize_project_keys', id.toString())
    expect(rpc).toHaveBeenNthCalledWith(3, client, 'get_public', id.toString())
    expect(updateOne).toHaveBeenCalledWith({ _id: id.toString(), initialKeysPending: true }, { $unset: { initialKeysPending: 1 } })
  })

  it('does not reissue credentials for existing projects without the marker', async () => {
    findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: id }) })
    await service.getPublic(id.toString())
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith(client, 'get_public', id.toString())
  })

  it('does not allow project updates to set ownership or initialization state', async () => {
    await service.update(id.toString(), { name: 'Renamed', ownerId: 'other', initialKeysPending: true } as any)
    expect(findByIdAndUpdate).toHaveBeenCalledWith(id.toString(), { name: 'Renamed', description: undefined }, { new: true })
  })
})
