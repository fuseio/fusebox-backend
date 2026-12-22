import { CreateProjectDto } from '@app/accounts-service/projects/dto/create-project.dto'
import { UpdateProjectDto } from '@app/accounts-service/projects/dto/update-project.dto'
import { CreateSecretDto } from '@app/api-service/api-keys/dto/secret-key.dto'

import { Project } from '@app/accounts-service/projects/interfaces/project.interface'
import { projectModelString } from '@app/accounts-service/projects/projects.constants'
import { UsersService } from '@app/accounts-service/users/users.service'
import { apiService } from '@app/common/constants/microservices.constants'
import { Inject, Injectable } from '@nestjs/common'
import { ClientProxy } from '@nestjs/microservices'
import { Model } from 'mongoose'
import { callMSFunction } from '@app/common/utils/client-proxy'

@Injectable()
export class ProjectsService {
  constructor (
    @Inject(apiService) private readonly apiClient: ClientProxy,
    // @Inject(relayService) private readonly relayClient: ClientProxy,
    @Inject(projectModelString)
    private projectModel: Model<Project>,
    private usersService: UsersService
  ) { }

  async create (createProjectDto: CreateProjectDto): Promise<Project> {
    const createdProject = await this.projectModel.create({
      ownerId: createProjectDto.ownerId,
      name: createProjectDto.name,
      description: createProjectDto.description,
      initialKeysPending: true
    })
    await this.initializePendingKeys(createdProject._id.toString())
    return this.projectModel.findById(createdProject._id)
  }

  // A transport failure can occur after the API service has committed the keys.
  // Retain the saved project and retry initialization on its next key operation.
  private async initializePendingKeys (projectId: string): Promise<void> {
    const project = await this.projectModel.findById(projectId).select('+initialKeysPending')
    if (!project?.initialKeysPending) return

    await callMSFunction(this.apiClient, 'initialize_project_keys', projectId.toString())
    await this.projectModel.updateOne({ _id: projectId, initialKeysPending: true }, {
      $unset: { initialKeysPending: 1 }
    })
  }

  async findOne (id: string): Promise<Project> {
    return this.projectModel.findById(id)
  }

  async findOneByOwnerId (ownerId: string): Promise<Project> {
    return this.projectModel.findOne({ ownerId })
  }

  async findAll (auth0Id: string): Promise<Project[]> {
    const userId = await this.usersService.findOneByAuth0Id(auth0Id)
    return this.projectModel.find({ ownerId: userId._id })
  }

  async update (
    id: string,
    updateProjectDto: UpdateProjectDto
  ): Promise<Project> {
    const { name, description } = updateProjectDto
    return this.projectModel.findByIdAndUpdate(id, { name, description }, {
      new: true
    })
  }

  async createSecret (createSecretDto: CreateSecretDto) {
    await this.initializePendingKeys(createSecretDto.projectId)
    const secret = await callMSFunction(this.apiClient, 'create_secret', createSecretDto)
    // if (secret) {
    //   callMSFunction(this.relayClient, 'create_account', projectId)
    // }
    return secret
  }

  async createSandboxKey (projectId: string) {
    await this.initializePendingKeys(projectId)
    const sandboxKey = await callMSFunction(this.apiClient, 'create_sandbox_key', projectId)
    return sandboxKey
  }

  async getProjectBySponsorId (sponsorId: string) {
    return this.projectModel.find({
      'paymasterInfo.sponsorId': sponsorId
    })
  }

  async getSandboxKey (projectId: string) {
    await this.initializePendingKeys(projectId)
    return callMSFunction(this.apiClient, 'get_sandbox_key', projectId)
  }

  async checkIfSecretExists (projectId: string) {
    await this.initializePendingKeys(projectId)
    const apiKeysInfo = await callMSFunction(this.apiClient, 'get_api_keys_info', projectId)

    if (apiKeysInfo?.secretLastFourChars) {
      return true
    }
    return false
  }

  async getApiKeysInfo (projectId: string) {
    await this.initializePendingKeys(projectId)
    return callMSFunction(this.apiClient, 'get_api_keys_info', projectId)
  }

  async updateSecret (projectId: string) {
    await this.initializePendingKeys(projectId)
    return callMSFunction(this.apiClient, 'update_secret', projectId)
  }

  async getPublic (projectId: string) {
    await this.initializePendingKeys(projectId)
    return callMSFunction(this.apiClient, 'get_public', projectId)
  }
}
