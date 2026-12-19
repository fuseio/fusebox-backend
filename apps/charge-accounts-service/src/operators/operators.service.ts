import { BadRequestException, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, InternalServerErrorException, Logger } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { ethers } from 'ethers'
import { notificationsService, smartWalletsService } from '@app/common/constants/microservices.constants'
import { PaymasterService } from '@app/accounts-service/paymaster/paymaster.service'
import { UsersService } from '@app/accounts-service/users/users.service'
import { AuthOperatorDto } from '@app/accounts-service/operators/dto/auth-operator.dto'
import paymasterAbi from '@app/api-service/paymaster-api/abi/FuseVerifyingPaymasterSingleton.abi.json'
import etherspotWalletFactoryAbi from '@app/accounts-service/operators/abi/EtherspotWalletFactory.abi.json'
import { ConfigService } from '@nestjs/config'
import { CreateOperatorUserDto } from '@app/accounts-service/operators/dto/create-operator-user.dto'
import { OperatorWallet } from '@app/accounts-service/operators/interfaces/operator-wallet.interface'
import { operatorWalletModelString, operatorRefreshTokenModelString, operatorInvoiceModelString, operatorCheckoutModelString, chargeBridgeModelString, operatorAccessTokenAudience, operatorRefreshTokenAudience, operatorTokenIssuer } from '@app/accounts-service/operators/operators.constants'
import { Model, ObjectId } from 'mongoose'
import { WebhookEvent } from '@app/apps-service/payments/interfaces/webhook-event.interface'
import { ProjectsService } from '@app/accounts-service/projects/projects.service'
import { callMSFunction } from '@app/common/utils/client-proxy'
import { ClientProxy } from '@nestjs/microservices'
import { CreateWebhookAddressesDto } from '@app/notifications-service/webhooks/dto/create-webhook-addresses.dto'
import { AnalyticsService } from '@app/common/services/analytics.service'
import axios, { AxiosRequestConfig } from 'axios'
import { User } from '@app/accounts-service/users/interfaces/user.interface'
import { OperatorProject } from '@app/accounts-service/operators/interfaces/operator-project.interface'
import { OperatorUserProjectResponse } from '@app/accounts-service/operators/interfaces/operator-user-project-response.interface'
import { OperatorRefreshToken } from '@app/accounts-service/operators/interfaces/operator-refresh-token.interface'
import { Response } from 'express'
import * as bcrypt from 'bcryptjs'
import { CreateOperatorWalletDto } from '@app/accounts-service/operators/dto/create-operator-wallet.dto'
import { OperatorInvoice } from '@app/accounts-service/operators/interfaces/operator-invoice.interface'
import { Cron, CronExpression } from '@nestjs/schedule'
import erc20Abi from '@app/network-service/common/constants/abi/Erc20.json'
import { CreateOperatorCheckoutDto } from '@app/accounts-service/operators/dto/create-operator-checkout.dto'
import { OperatorCheckout } from '@app/accounts-service/operators/interfaces/operator-checkout.interface'
import { ChargeCheckoutWebhookEvent } from '@app/accounts-service/operators/interfaces/charge-checkout-webhook-event.interface'
import { ChargeCheckoutBillingCycle, ChargeCheckoutPaymentStatus } from '@app/accounts-service/operators/interfaces/charge-checkout.interface'
import { differenceInMonths, getDate, getDaysInMonth, startOfMonth } from 'date-fns'
import { monthsInYear } from 'date-fns/constants'
import { BundlerProvider } from '@app/api-service/bundler-api/interfaces/bundler.interface'
import { CreateChargeBridgeDto } from '@app/accounts-service/operators/dto/create-charge-bridge.dto'
import { ChargeBridge } from '@app/accounts-service/operators/interfaces/charge-bridge.interface'
import TradeService from '@app/common/token/trade.service'

@Injectable()
export class OperatorsService {
  private readonly logger = new Logger(OperatorsService.name)
  constructor (
    private readonly jwtService: JwtService,
    private readonly usersService: UsersService,
    private configService: ConfigService,
    @Inject(operatorWalletModelString)
    private operatorWalletModel: Model<OperatorWallet>,
    private readonly paymasterService: PaymasterService,
    private readonly projectsService: ProjectsService,
    @Inject(smartWalletsService)
    private readonly dataLayerClient: ClientProxy,
    @Inject(notificationsService)
    private readonly notificationsClient: ClientProxy,
    private readonly analyticsService: AnalyticsService,
    @Inject(operatorRefreshTokenModelString)
    private operatorRefreshTokenModel: Model<OperatorRefreshToken>,
    @Inject(operatorInvoiceModelString)
    private operatorInvoiceModel: Model<OperatorInvoice>,
    @Inject(operatorCheckoutModelString)
    private operatorCheckoutModel: Model<OperatorCheckout>,
    @Inject(chargeBridgeModelString)
    private chargeBridgeModel: Model<ChargeBridge>,
    private readonly tradeService: TradeService
  ) { }

  async checkOperatorExistenceByEoaAddress (eoaAddress: string): Promise<number> {
    const operator = await this.usersService.findOneByAuth0Id(eoaAddress)
    return operator ? 200 : 404
  }

  async validate (authOperatorDto: AuthOperatorDto, response: Response) {
    try {
      const recoveredAddress = ethers.utils.verifyMessage(authOperatorDto.message, authOperatorDto.signature)
      if (authOperatorDto.externallyOwnedAccountAddress !== recoveredAddress) {
        throw new HttpException('Wallet ownership verification failed', HttpStatus.FORBIDDEN)
      }
      await this.createOperatorJwtTokens(recoveredAddress, response)
      response.status(200).send()
    } catch (error) {
      this.logger.error(`Failed to validate operator: ${error.message}`)
      throw error
    }
  }

  async getOperatorUserAndProject (auth0Id: string) {
    try {
      const user = await this.usersService.findOneByAuth0Id(auth0Id)
      if (!user) {
        throw new HttpException('User not found', HttpStatus.NOT_FOUND)
      }

      const wallet = await this.findWalletOwner(user._id)
      if (!wallet) {
        throw new HttpException('Wallet not found', HttpStatus.NOT_FOUND)
      }

      const projectObject = await this.projectsService.findOneByOwnerId(user._id)
      if (!projectObject) {
        throw new HttpException('Project not found', HttpStatus.NOT_FOUND)
      }

      const apiKeyInfo = await this.projectsService.getApiKeysInfo(projectObject._id)
      if (!apiKeyInfo) {
        throw new HttpException('API Key info not found', HttpStatus.NOT_FOUND)
      }

      const paymasters = await this.paymasterService.findActivePaymasters(projectObject._id)
      if (!paymasters || paymasters.length === 0) {
        throw new HttpException('No active paymasters found', HttpStatus.NOT_FOUND)
      }

      const project: OperatorProject = {
        id: projectObject._id,
        ownerId: projectObject.ownerId,
        name: projectObject.name,
        description: projectObject.description,
        publicKey: apiKeyInfo.publicKey,
        sandboxKey: apiKeyInfo.sandboxKey,
        secretPrefix: apiKeyInfo.secretPrefix,
        secretLastFourChars: apiKeyInfo.secretLastFourChars,
        sponsorId: paymasters[0].sponsorId
      }

      return this.constructUserProjectResponse(user, project, wallet)
    } catch (error) {
      this.errorHandler(error)
    }
  }

  async createOperatorUserAndProjectAndWallet (createOperatorUserDto: CreateOperatorUserDto, auth0Id: string) {
    this.validateInput(createOperatorUserDto, auth0Id)

    try {
      const user = await this.createUser(createOperatorUserDto, auth0Id)
      const projectObject = await this.createProject(user, createOperatorUserDto)
      const secretKey = await this.createProjectSecret(projectObject)
      const apiKeyInfo = await this.projectsService.getApiKeysInfo(projectObject._id)
      const sponsorId = await this.createPaymasters(projectObject)
      const eventData = {
        email: user.email,
        apiKey: apiKeyInfo.publicKey
      }
      this.googleFormSubmit(createOperatorUserDto)
      this.analyticsService.trackEvent('New Operator Created', { ...eventData }, { user_id: user?.auth0Id })
      const project: OperatorProject = {
        id: projectObject._id,
        ownerId: projectObject.ownerId,
        name: projectObject.name,
        description: projectObject.description,
        publicKey: apiKeyInfo.publicKey,
        sandboxKey: apiKeyInfo.sandboxKey,
        secretPrefix: apiKeyInfo.secretPrefix,
        secretLastFourChars: apiKeyInfo.secretLastFourChars,
        sponsorId
      }
      return this.constructUserProjectResponse(user, project, undefined, secretKey)
    } catch (error) {
      this.errorHandler(error)
    }
  }

  private async createUser (createOperatorUserDto: CreateOperatorUserDto, auth0Id: string) {
    return await this.usersService.create({
      name: `${createOperatorUserDto.firstName} ${createOperatorUserDto.lastName}`,
      email: createOperatorUserDto.email,
      auth0Id
    })
  }

  private async createProject (user: any, createOperatorUserDto: CreateOperatorUserDto) {
    return await this.projectsService.create({
      ownerId: user._id,
      name: createOperatorUserDto.name || user.name,
      description: createOperatorUserDto.description || 'Empty description'
    })
  }

  private async createProjectSecret (projectObject: any) {
    const { secretKey } = await this.projectsService.createSecret({ projectId: projectObject._id, createLegacyAccount: false })
    if (!secretKey) {
      throw new HttpException('Failed to create secret', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    return secretKey
  }

  private async createPaymasters (projectObject: any) {
    const paymasters = await this.paymasterService.create(projectObject._id, '0_1_0')
    if (!paymasters) {
      throw new HttpException('Failed to create paymasters', HttpStatus.INTERNAL_SERVER_ERROR)
    }
    return paymasters[0].sponsorId
  }

  async createOperatorWallet (createOperatorWalletDto: CreateOperatorWalletDto, auth0Id: string) {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }

    const operatorWalletCreationResult = await this.operatorWalletModel.create({
      ownerId: user._id,
      smartWalletAddress: createOperatorWalletDto.smartWalletAddress.toLowerCase()
    })
    if (!operatorWalletCreationResult) {
      throw new HttpException('Failed to create operator wallet', HttpStatus.INTERNAL_SERVER_ERROR)
    }

    await this.addAddressToOperatorsWebhook(operatorWalletCreationResult.smartWalletAddress)
    await this.addAddressToTokenReceiveWebhook(operatorWalletCreationResult.smartWalletAddress)

    return operatorWalletCreationResult
  }

  async migrateOperatorWallet (migrateOperatorWalletDto: CreateOperatorWalletDto, auth0Id: string) {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }

    const existingWallet = await this.operatorWalletModel.findOne({ ownerId: user._id })
    if (existingWallet.etherspotSmartWalletAddress) {
      throw new HttpException('Already migrated operator wallet', HttpStatus.BAD_REQUEST)
    }

    await this.operatorWalletModel.findOneAndUpdate(
      { ownerId: user._id },
      { $rename: { smartWalletAddress: 'etherspotSmartWalletAddress' } }
    )
    const operatorWalletResult = await this.operatorWalletModel.findOneAndUpdate(
      { ownerId: user._id },
      { $set: { smartWalletAddress: migrateOperatorWalletDto.smartWalletAddress.toLowerCase() } },
      { new: true }
    )
    if (!operatorWalletResult) {
      throw new HttpException('Failed to migrate operator wallet', HttpStatus.INTERNAL_SERVER_ERROR)
    }

    await this.addAddressToOperatorsWebhook(operatorWalletResult.smartWalletAddress)
    await this.addAddressToTokenReceiveWebhook(operatorWalletResult.smartWalletAddress)

    return operatorWalletResult
  }

  private constructUserProjectResponse (user: User, project: OperatorProject, wallet?: OperatorWallet, secretKey?: string): OperatorUserProjectResponse {
    // Constructs the response object from the entities
    return {
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        auth0Id: user.auth0Id,
        smartWalletAddress: wallet?.smartWalletAddress ?? '0x',
        isActivated: wallet?.isActivated ?? false,
        createdAt: user.createdAt,
        etherspotSmartWalletAddress: wallet?.etherspotSmartWalletAddress ?? null
      },
      project: {
        id: project.id,
        ownerId: project.ownerId,
        name: project.name,
        description: project.description,
        publicKey: project.publicKey,
        sandboxKey: project.sandboxKey,
        secretPrefix: project.secretPrefix,
        secretLastFourChars: project.secretLastFourChars,
        sponsorId: project.sponsorId,
        secretKey
      }
    }
  }

  private errorHandler (error: any) {
    // Improved error handling, distinguishing between different error types
    if (error instanceof HttpException) {
      this.logger.error(`Failed to create operator: ${error.getResponse()}`)
      throw new InternalServerErrorException(error.message)
    } else {
      this.logger.error(`Failed to create operator: ${error.message}`)
      throw new InternalServerErrorException(error.message)
    }
  }

  async predictWallet (owner: string, index: number, ver: string, environment: string): Promise<string> {
    const paymasterEnvs = this.configService.getOrThrow(`paymaster.${ver}`)
    const contractAddress = paymasterEnvs[environment].etherspotWalletFactoryContractAddress

    const provider = new ethers.providers.JsonRpcProvider(paymasterEnvs[environment].url)
    const contract = new ethers.Contract(contractAddress, etherspotWalletFactoryAbi, provider)

    try {
      return await contract.getAddress(owner, index)
    } catch (error) {
      throw new InternalServerErrorException(`Failed to predict wallet: ${error}`)
    }
  }

  async handleWebhookReceiveAndFundPaymasterAndDeleteWalletAddressFromOperatorsWebhook (webhookEvent: WebhookEvent): Promise<void> {
    this.logger.log(`handleWebhook: ${JSON.stringify(webhookEvent)}`)
    const DEPOSIT_REQUIRED = 10 // Consider moving to a config or class constant
    const valueEthInWebhookEvent = webhookEvent.valueEth
    const address = webhookEvent.to.toLowerCase()

    try {
      if (webhookEvent.direction !== 'incoming') {
        throw new HttpException('Webhook event direction is not incoming.', HttpStatus.BAD_REQUEST)
      }
      if (webhookEvent.tokenType !== 'FUSE') {
        throw new HttpException('Webhook event token type is not FUSE.', HttpStatus.BAD_REQUEST)
      }
      if (!webhookEvent.to || webhookEvent.to.trim() === '') {
        throw new HttpException('Webhook event "to" address is missing or empty.', HttpStatus.BAD_REQUEST)
      }

      const balance = await this.getBalance(address, '0_1_0', 'production')
      if (!balance) {
        throw new HttpException('Failed to retrieve balance.', HttpStatus.INTERNAL_SERVER_ERROR)
      }
      const isBalanceSufficient = parseFloat(balance) >= DEPOSIT_REQUIRED

      if (parseFloat(balance) < parseFloat(valueEthInWebhookEvent)) {
        throw new HttpException('Webhook event contains more FUSE than onChain balance', HttpStatus.OK)
      }
      if (!isBalanceSufficient) {
        throw new HttpException('Balance is not sufficient', HttpStatus.OK)
      }

      const wallet = await this.findOperatorBySmartWallet(address)
      if (!wallet) {
        throw new HttpException('Wallet not found.', HttpStatus.NOT_FOUND)
      }
      if (wallet.isActivated) {
        throw new HttpException('Account already activated', HttpStatus.OK)
      }

      const project = await this.projectsService.findOneByOwnerId(wallet.ownerId)
      if (!project) {
        throw new HttpException('Project not found.', HttpStatus.NOT_FOUND)
      }

      const [paymaster] = await this.paymasterService.findActivePaymasters(project._id)
      if (!paymaster?.sponsorId) {
        throw new HttpException(`Sponsor id for project id: ${project._id} is missing`, HttpStatus.INTERNAL_SERVER_ERROR)
      }

      await this.fundPaymaster(paymaster.sponsorId, '1', '0_1_0', 'production')
      // Note: If the 'fundPaymaster' call fails, the operator's account will not be activated,
      // and the webhook call will respond negatively. In such cases, a retry mechanism from the
      // notification service will be utilized.
      await this.updateIsActivated(wallet._id, true)
      try {
        this.operatorAccountActivationEvent({ id: wallet.ownerId, projectId: project._id })
      } catch (error) {
        this.logger.error(`Error on sending activation event to Amplitude: ${error}`)
      }
      await this.deleteAddressFromOperatorsWebhook(address)
    } catch (error) {
      if (error instanceof HttpException) {
        this.logger.error(`Error on operator funding: ${error.getResponse()}`)
        throw error // Rethrow the HttpException to be handled by NestJS's global exception filter
      } else {
        this.logger.error(`Error on operator funding: ${error.message}`)
        throw new InternalServerErrorException(error.message)
      }
    }
  }

  async fundPaymaster (sponsorId: string, amount: string, ver: string, environment: string): Promise<any> {
    const paymasterEnvs = this.configService.getOrThrow(`paymaster.${ver}`)
    const contractAddress = paymasterEnvs[environment].paymasterContractAddress
    const privateKey = this.configService.get('PAYMASTER_FUNDER_PRIVATE_KEY')
    const provider = new ethers.providers.JsonRpcProvider(paymasterEnvs[environment].url)
    const wallet = new ethers.Wallet(privateKey, provider)
    const contract = new ethers.Contract(contractAddress, paymasterAbi, wallet)
    const ether = ethers.utils.parseEther(amount)
    try {
      // Estimate gas
      const gasEstimate = await contract.estimateGas.depositFor(sponsorId, { value: ether })

      // Get current fee data
      const feeData = await provider.getFeeData()

      // Ensure minimum priority fee of 10 Gwei
      const minPriorityFee = ethers.utils.parseUnits('10', 'gwei')
      const maxPriorityFeePerGas = ethers.BigNumber.from(feeData.maxPriorityFeePerGas).gt(minPriorityFee)
        ? feeData.maxPriorityFeePerGas
        : minPriorityFee

      // Calculate max fee: max(2 * baseFee + maxPriorityFeePerGas, feeData.maxFeePerGas)
      const maxFeePerGas = ethers.BigNumber.from(feeData.lastBaseFeePerGas).mul(2).add(maxPriorityFeePerGas)
      const finalMaxFeePerGas = maxFeePerGas.gt(feeData.maxFeePerGas) ? maxFeePerGas : feeData.maxFeePerGas

      const txOptions = {
        value: ether,
        maxPriorityFeePerGas,
        maxFeePerGas: finalMaxFeePerGas,
        gasLimit: gasEstimate.mul(12).div(10) // Add 20% buffer to estimated gas
      }

      this.logger.log(`Sending transaction with options: ${JSON.stringify(txOptions)}`)

      await contract.depositFor(sponsorId, txOptions)

      return HttpStatus.OK
    } catch (error) {
      this.logger.error(`depositFor fund paymaster failed: ${sponsorId} value: ${amount} etherAmount: ${ether} error: ${error}`)
      throw new InternalServerErrorException(`depositFor fund paymaster error: ${error}`)
    }
  }

  async getSponsoredTransactionsCount (auth0Id: string) {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    const project = await this.projectsService.findOneByOwnerId(user._id)
    const apiKey = await this.projectsService.getApiKeysInfo(project._id)
    const publicKey = apiKey.publicKey
    let sponsoredTransactions = 0
    if (publicKey) {
      const startDate = startOfMonth(new Date()).toISOString()
      sponsoredTransactions = await callMSFunction(this.dataLayerClient, 'sponsored-transactions-count', { apiKey: publicKey, startDate })
        .catch(e => {
          this.logger.log(`sponsored-transactions-count failed: ${JSON.stringify(e)}`)
        })
    }
    return { sponsoredTransactions }
  }

  private validateInput (createOperatorUserDto: CreateOperatorUserDto, auth0Id: string) {
    if (!createOperatorUserDto.email || !createOperatorUserDto.firstName || !createOperatorUserDto.lastName) {
      throw new BadRequestException('Missing required fields in createOperatorUserDto')
    }
    if (!auth0Id) {
      throw new BadRequestException('auth0Id is required')
    }
  }

  async findWalletOwner (value: string): Promise<OperatorWallet> {
    return this.operatorWalletModel.findOne({ ownerId: value })
  }

  async findOperatorBySmartWallet (value: string): Promise<OperatorWallet> {
    return this.operatorWalletModel.findOne({ smartWalletAddress: value.toLowerCase() })
  }

  async findAllOperatorWallets (): Promise<OperatorWallet[]> {
    return this.operatorWalletModel.find()
  }

  async updateIsActivated (_id: ObjectId, isActivated: boolean): Promise<any> {
    return this.operatorWalletModel.updateOne({ _id }, { isActivated })
  }

  async updateIsActivatedByOwnerId (ownerId: string, isActivated: boolean): Promise<any> {
    return this.operatorWalletModel.updateOne({ ownerId }, { isActivated })
  }

  async getBalance (address: string, ver: string, environment: string): Promise<string> {
    const paymasterEnvs = this.configService.getOrThrow(`paymaster.${ver}`)
    const provider = new ethers.providers.JsonRpcProvider(paymasterEnvs[environment].url)
    try {
      const balance = await provider.getBalance(address)
      return ethers.utils.formatEther(balance)
    } catch (error) {
      throw new InternalServerErrorException(`getBalance error: ${error}`)
    }
  }

  async checkWalletActivationStatus (auth0Id) {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    const wallet = await this.findWalletOwner(user._id)
    return wallet?.isActivated || false
  }

  async addAddressToOperatorsWebhook (walletAddress: string) {
    const webhookId = this.configService.get('PAYMASTER_FUNDER_WEBHOOK_ID')
    const requestBody: CreateWebhookAddressesDto = {
      webhookId,
      addresses: [walletAddress]
    }
    return callMSFunction(this.notificationsClient, 'create_addresses', requestBody)
  }

  async addAddressToTokenReceiveWebhook (walletAddress: string) {
    const webhookId = this.configService.get('INCOMING_TOKEN_TRANSFERS_WEBHOOK_ID')
    const requestBody: CreateWebhookAddressesDto = {
      webhookId,
      addresses: [walletAddress]
    }
    return callMSFunction(this.notificationsClient, 'create_addresses', requestBody)
  }

  async deleteAddressFromOperatorsWebhook (walletAddress: string) {
    const webhookId = this.configService.get('PAYMASTER_FUNDER_WEBHOOK_ID')
    const requestBody: CreateWebhookAddressesDto = {
      webhookId,
      addresses: [walletAddress]
    }
    return callMSFunction(this.notificationsClient, 'delete_addresses', requestBody)
  }

  async operatorAccountActivationEvent ({ id, projectId }) {
    try {
      const user = await this.usersService.findOne(id)
      const publicKey = (await this.projectsService.getPublic(projectId)).publicKey
      const eventData = {
        email: user.email,
        apiKey: publicKey
      }
      this.analyticsService.trackEvent('Operator Account Activated', { ...eventData }, { user_id: user?.auth0Id })
    } catch (error) {
      this.logger.error('Error tracking event:', error)
    }
  }

  async googleFormSubmit (createOperatorUserDto: CreateOperatorUserDto) {
    try {
      const formActionUrl = this.configService.get('googleOperatorFormUrl')

      if (!formActionUrl) {
        this.logger.warn('Google Form URL not configured, skipping form submission')
        return
      }

      const formData = new URLSearchParams()
      formData.append('entry.1781500597', createOperatorUserDto.email)
      formData.append('entry.1823923312', createOperatorUserDto.firstName)
      formData.append('entry.995318623', createOperatorUserDto.lastName)
      formData.append('entry.1016494914', createOperatorUserDto.name)

      await axios.post(formActionUrl, formData, {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      })

      this.logger.log('Submission to Google Form successful')
    } catch (error) {
      this.logger.error('Google Form submission failed:', error.message)
    }
  }

  async findRefreshToken (auth0Id: string): Promise<OperatorRefreshToken> {
    return this.operatorRefreshTokenModel.findOne({ auth0Id }).sort({ createdAt: -1 })
  }

  async createRefreshToken (auth0Id: string, refreshToken: string): Promise<OperatorRefreshToken> {
    return this.operatorRefreshTokenModel.create({ auth0Id, refreshToken })
  }

  async markRefreshTokenAsUsed (refreshToken: string) {
    return this.operatorRefreshTokenModel.updateOne(
      { refreshToken, usedAt: null },
      { usedAt: new Date() }
    )
  }

  async invalidateRefreshTokens (auth0Id: string) {
    return this.operatorRefreshTokenModel.updateMany(
      { auth0Id, invalidAt: null },
      { invalidAt: new Date() }
    )
  }

  async hashRefreshToken (token: string) {
    const salt = await bcrypt.genSalt()
    return bcrypt.hash(token, salt)
  }

  async compareRefreshToken (plainToken: string, hashedToken: string) {
    return bcrypt.compare(plainToken, hashedToken)
  }

  async validateRefreshToken (token: string, response: Response) {
    try {
      const verifiedRefreshToken = this.jwtService.verify(
        token,
        {
          secret: this.configService.getOrThrow<string>('OPERATOR_REFRESH_JWT_SECRET'),
          algorithms: ['HS256'],
          issuer: operatorTokenIssuer,
          audience: operatorRefreshTokenAudience
        }
      )
      if (typeof verifiedRefreshToken?.sub !== 'string' || !verifiedRefreshToken.sub || typeof verifiedRefreshToken.exp !== 'number') {
        throw new HttpException('Refresh token verification failed', HttpStatus.UNAUTHORIZED)
      }

      const refreshToken = await this.findRefreshToken(verifiedRefreshToken.sub)
      if (!refreshToken) {
        throw new HttpException('Refresh token does not exist', HttpStatus.NOT_FOUND)
      }

      if (verifiedRefreshToken.sub !== refreshToken.auth0Id) {
        throw new HttpException('Refresh token does not match', HttpStatus.UNAUTHORIZED)
      }

      const currentTime = Math.floor(Date.now() / 1000)
      if (currentTime > verifiedRefreshToken.exp) {
        throw new HttpException('Refresh token expired', HttpStatus.UNAUTHORIZED)
      }

      const hashedRefreshToken = refreshToken.refreshToken
      const comparedRefreshToken = await this.compareRefreshToken(token, hashedRefreshToken)
      if (!comparedRefreshToken) {
        throw new HttpException('Refresh token comparison failed', HttpStatus.UNAUTHORIZED)
      }

      if (refreshToken.invalidAt) {
        throw new HttpException('Refresh token invalidated', HttpStatus.FORBIDDEN)
      }
      if (refreshToken.usedAt) {
        await this.invalidateRefreshTokens(refreshToken.auth0Id)
        throw new HttpException('Refresh token used', HttpStatus.FORBIDDEN)
      }

      await this.markRefreshTokenAsUsed(hashedRefreshToken)
      await this.createOperatorJwtTokens(refreshToken.auth0Id, response)

      response.status(200).send()
    } catch (error) {
      this.logger.error(`Failed to validate operator refresh token: ${error.message}`)
      throw error
    }
  }

  async createOperatorJwtTokens (auth0Id: string, response: Response) {
    const tenMinutesInSeconds = 10 * 60
    const oneDayInSeconds = 24 * 60 * 60
    const milliseconds = 1000

    const accessToken = this.jwtService.sign(
      {
        sub: auth0Id
      },
      {
        secret: this.configService.getOrThrow<string>('OPERATOR_ACCESS_JWT_SECRET'),
        algorithm: 'HS256',
        issuer: operatorTokenIssuer,
        audience: operatorAccessTokenAudience,
        expiresIn: tenMinutesInSeconds
      }
    )
    const refreshToken = this.jwtService.sign(
      {
        sub: auth0Id
      },
      {
        secret: this.configService.getOrThrow<string>('OPERATOR_REFRESH_JWT_SECRET'),
        algorithm: 'HS256',
        issuer: operatorTokenIssuer,
        audience: operatorRefreshTokenAudience,
        expiresIn: oneDayInSeconds
      }
    )

    response.cookie('operator_access_token', accessToken, {
      httpOnly: true,
      secure: true,
      maxAge: tenMinutesInSeconds * milliseconds,
      sameSite: this.configService.get('CONSOLE_DAPP_URL') ? 'lax' : 'none'
    })
    response.cookie('operator_refresh_token', refreshToken, {
      httpOnly: true,
      secure: true,
      maxAge: oneDayInSeconds * milliseconds,
      sameSite: this.configService.get('CONSOLE_DAPP_URL') ? 'lax' : 'none'
    })

    const hashedRefreshToken = await this.hashRefreshToken(refreshToken)
    return this.createRefreshToken(auth0Id, hashedRefreshToken)
  }

  async createInvoice (ownerId: string, amount: number, currency: string, txHash: string, amountUsd?: number): Promise<OperatorInvoice> {
    return this.operatorInvoiceModel.create({ ownerId, amount, currency, txHash, amountUsd })
  }

  async findInvoices (ownerId: string): Promise<OperatorInvoice[]> {
    return this.operatorInvoiceModel.find({ ownerId })
  }

  async findFirstDayOfMonthInvoice (ownerId: string): Promise<OperatorInvoice> {
    const currentDate = new Date()
    const firstDayOfMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1)
    return this.operatorInvoiceModel.findOne({ ownerId, createdAt: { $gte: firstDayOfMonth } })
  }

  async subscriptionWeb3 (environment: string) {
    const version = '0_1_0'
    const paymasterEnvs = this.configService.getOrThrow(`paymaster.${version}.${environment}`)
    const tokenEnvs = this.configService.getOrThrow(`token.${environment}`)
    const contractAddress = tokenEnvs.wfuseContractAddress
    const privateKey = this.configService.get('PAYMASTER_FUNDER_PRIVATE_KEY')
    const provider = new ethers.providers.JsonRpcProvider(paymasterEnvs.url)
    const wallet = new ethers.Wallet(privateKey, provider)
    const contract = new ethers.Contract(contractAddress, erc20Abi, wallet)
    const symbol = await contract.symbol()
    return {
      contractAddress,
      provider,
      wallet,
      contract,
      symbol
    }
  }

  subscriptionInfo () {
    const payment = 50
    const decimals = 18
    const amount = ethers.utils.parseUnits(payment.toString(), decimals)

    const today = new Date()
    const daysInMonth = getDaysInMonth(today)
    const dayOfMonth = getDate(today)
    const remainingDays = daysInMonth - dayOfMonth + 1
    const proratedFactor = remainingDays / daysInMonth

    const tiers = {
      [ChargeCheckoutBillingCycle.YEARLY]: {
        percentageOff: 30,
        multiplier: monthsInYear
      },
      [ChargeCheckoutBillingCycle.MONTHLY]: {
        percentageOff: 0,
        multiplier: 1
      }
    }

    function calculateAmount (billingCycle) {
      const { percentageOff, multiplier } = tiers[billingCycle]
      const discount = payment * (percentageOff / 100)
      return (payment - discount) * multiplier
    }

    function calculateProrated (billingCycle) {
      const calculatedAmount = calculateAmount(billingCycle)
      return Math.round(payment * proratedFactor + calculatedAmount - payment)
    }

    return {
      payment,
      decimals,
      amount,
      calculateAmount,
      calculateProrated
    }
  }

  async operatorSubscriptionPaidEvent ({ id, token, amount }) {
    try {
      const user = await this.usersService.findOne(id)
      if (!user) {
        throw new HttpException('User not found', HttpStatus.NOT_FOUND)
      }

      const project = await this.projectsService.findOneByOwnerId(user._id)
      if (!project) {
        throw new HttpException('Project not found', HttpStatus.NOT_FOUND)
      }

      const apiKey = await this.projectsService.getApiKeysInfo(project._id)
      if (!apiKey) {
        throw new HttpException('API Key info not found', HttpStatus.NOT_FOUND)
      }

      const eventData = {
        email: user.email,
        apiKey: apiKey.publicKey,
        token,
        amount
      }
      this.analyticsService.trackEvent('Operator Subscription Paid', { ...eventData }, { user_id: user?.auth0Id })
    } catch (error) {
      this.logger.error('Error tracking Operator Subscription Paid event:', error)
    }
  }

  async createSubscription (auth0Id: string): Promise<OperatorInvoice> {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }

    const operatorWallet = await this.findWalletOwner(user._id)
    if (!operatorWallet) {
      throw new HttpException('Operator wallet not found.', HttpStatus.NOT_FOUND)
    }

    const { contractAddress, wallet, contract, symbol } = await this.subscriptionWeb3('production')
    const { decimals, calculateProrated } = this.subscriptionInfo()
    const proratedAmount = calculateProrated(ChargeCheckoutBillingCycle.MONTHLY)

    const tokenPrice = await this.tradeService.getTokenPriceByAddress(contractAddress)
    if (!tokenPrice || tokenPrice <= 0) {
      throw new HttpException('Token price is not available', HttpStatus.INTERNAL_SERVER_ERROR)
    }

    const proratedTokenAmount = proratedAmount / tokenPrice
    const amount = ethers.utils.parseUnits(proratedTokenAmount.toString(), decimals)

    const allowance = await contract.allowance(operatorWallet.smartWalletAddress, wallet.address)
    this.logger.log('subscriptionAllowance', JSON.stringify({ allowance: allowance.toString(), amount: amount.toString(), proratedTokenAmount, proratedAmount, tokenPrice, smartWalletAddress: operatorWallet.smartWalletAddress, walletAddress: wallet.address, contractAddress }, null, 2))
    if (allowance.lt(amount)) {
      throw new HttpException('Insufficient allowance', HttpStatus.BAD_REQUEST)
    }

    const transfer = await contract.transferFrom(operatorWallet.smartWalletAddress, wallet.address, amount)
    const tx = await transfer.wait()
    const txHash = tx?.transactionHash
    if (!txHash) {
      throw new HttpException('Transaction failed', HttpStatus.BAD_REQUEST)
    }

    const invoice = await this.createInvoice(user._id, proratedTokenAmount, symbol, txHash, proratedAmount)
    await this.updateIsActivated(operatorWallet._id, true)

    this.operatorSubscriptionPaidEvent({ id: user._id, token: symbol, amount: proratedTokenAmount })

    return invoice
  }

  async getSubscriptions (auth0Id: string): Promise<OperatorInvoice[]> {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }

    return this.findInvoices(user._id)
  }

  private async retryGetTokenPrice (tokenAddress: string, retries = 3, delayMinutes = 15): Promise<number> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      const tokenPrice = await this.tradeService.getTokenPriceByAddress(tokenAddress)
      if (tokenPrice && tokenPrice > 0) {
        return tokenPrice
      }

      this.logger.warn(`Token price fetch attempt ${attempt}/${retries} failed. Retrying in ${delayMinutes} minutes...`)
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, delayMinutes * 60 * 1000))
      }
    }
    throw new Error('Failed to get token price after multiple attempts')
  }

  @Cron(CronExpression.EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT)
  async processMonthlySubscriptions () {
    try {
      const operatorWallets = await this.findAllOperatorWallets()
      const { contractAddress, wallet, contract, symbol } = await this.subscriptionWeb3('production')
      const { payment, decimals } = this.subscriptionInfo()

      const tokenPrice = await this.retryGetTokenPrice(contractAddress)

      const tokenAmount = payment / tokenPrice
      const amount = ethers.utils.parseUnits(tokenAmount.toString(), decimals)

      for (const operatorWallet of operatorWallets) {
        const invoice = await this.findFirstDayOfMonthInvoice(operatorWallet.ownerId)
        if (invoice) {
          this.logger.log(`Invoice already exists for ${operatorWallet.ownerId}`)
          continue
        }

        const allowance = await contract.allowance(operatorWallet.smartWalletAddress, wallet.address)
        if (allowance.lt(amount)) {
          this.logger.log(`Insufficient allowance for ${operatorWallet.ownerId}`)
          await this.updateIsActivated(operatorWallet._id, false)
          continue
        }

        const balance = await contract.balanceOf(operatorWallet.smartWalletAddress)
        if (balance.lt(amount)) {
          this.logger.log(`Insufficient balance for ${operatorWallet.ownerId}`)
          await this.updateIsActivated(operatorWallet._id, false)
          continue
        }

        const transfer = await contract.transferFrom(operatorWallet.smartWalletAddress, wallet.address, amount)
        const tx = await transfer.wait()
        const txHash = tx?.transactionHash
        if (!txHash) {
          this.logger.log(`Transaction failed for ${operatorWallet.ownerId}`)
          await this.updateIsActivated(operatorWallet._id, false)
          continue
        }

        await this.createInvoice(operatorWallet.ownerId, tokenAmount, symbol, txHash, payment)
        await this.updateIsActivated(operatorWallet._id, true)

        this.operatorSubscriptionPaidEvent({ id: operatorWallet.ownerId, token: symbol, amount: tokenAmount })
      }
    } catch (error) {
      this.logger.error('Failed to process monthly subscriptions', error)
      throw error
    }
  }

  async findCheckout (sessionId: string) {
    return this.operatorCheckoutModel.findOne({ sessionId })
  }

  async findLastPaidCheckout (ownerId: string) {
    return this.operatorCheckoutModel.findOne({ ownerId, paymentStatus: ChargeCheckoutPaymentStatus.PAID }).sort({ createdAt: -1 })
  }

  async updateCheckout (sessionId: string, paymentStatus: string) {
    return this.operatorCheckoutModel.updateOne({ sessionId }, { paymentStatus })
  }

  async checkout (auth0Id: string, createOperatorCheckoutDto: CreateOperatorCheckoutDto) {
    try {
      const user = await this.usersService.findOneByAuth0Id(auth0Id)
      if (!user) {
        throw new HttpException('User not found', HttpStatus.NOT_FOUND)
      }

      const chargePaymentsApiUrl = this.configService.get('CHARGE_PAYMENTS_API_URL')
      const chargePaymentsApiKey = this.configService.get('CHARGE_PAYMENTS_API_KEY')
      const accountsUrl = this.configService.get('AUTH0_AUDIENCE')
      const expiresIn = 12000

      const { calculateProrated } = this.subscriptionInfo()
      const proratedAmount = calculateProrated(createOperatorCheckoutDto.billingCycle)

      const chargeResponse = await axios.post(
        `${chargePaymentsApiUrl}/payments/checkout/sessions?apiKey=${chargePaymentsApiKey}`,
        {
          successUrl: createOperatorCheckoutDto.successUrl,
          cancelUrl: createOperatorCheckoutDto.cancelUrl,
          webhookUrl: `${accountsUrl}/accounts/v1/operators/checkout/webhook`,
          expiresIn,
          lineItems: [
            {
              currency: 'usd',
              unitAmount: proratedAmount.toString(),
              quantity: '1',
              productData: {
                name: 'Console Operator'
              }
            }
          ]
        }
      )

      const checkout = await this.operatorCheckoutModel.create({
        ownerId: user._id,
        sessionId: chargeResponse.data.id,
        billingCycle: createOperatorCheckoutDto.billingCycle,
        amount: proratedAmount,
        ...chargeResponse.data
      })
      return checkout.url
    } catch (error) {
      this.logger.error(`Failed to checkout: ${error.message}`)
      throw error
    }
  }

  async getCheckoutSessions (auth0Id: string) {
    const user = await this.usersService.findOneByAuth0Id(auth0Id)
    if (!user) {
      throw new HttpException('User not found', HttpStatus.NOT_FOUND)
    }

    return this.operatorCheckoutModel.find(
      { ownerId: user._id },
      {
        billingCycle: 1,
        status: 1,
        paymentStatus: 1,
        createdAt: 1,
        updatedAt: 1,
        amount: 1
      }
    )
  }

  async handleCheckoutWebhook (webhookEvent: ChargeCheckoutWebhookEvent) {
    const checkout = await this.findCheckout(webhookEvent.sessionId)
    if (!checkout) {
      throw new HttpException('Checkout not found', HttpStatus.NOT_FOUND)
    }

    const isPaid = webhookEvent.paymentStatus === ChargeCheckoutPaymentStatus.PAID
    if (isPaid) {
      await this.updateIsActivatedByOwnerId(checkout.ownerId, true)
    }

    await this.updateCheckout(webhookEvent.sessionId, webhookEvent.paymentStatus)
  }

  async processMonthlyBilling () {
    const operatorWallets = await this.findAllOperatorWallets()
    for (const operatorWallet of operatorWallets) {
      const checkout = await this.findLastPaidCheckout(operatorWallet.ownerId)
      if (!checkout) {
        continue
      }

      const monthsSinceCreation = differenceInMonths(new Date(), checkout.createdAt)
      if (
        checkout.billingCycle === ChargeCheckoutBillingCycle.YEARLY &&
        monthsSinceCreation < monthsInYear
      ) {
        continue
      }

      const gracePeriod = 1
      if (monthsSinceCreation <= gracePeriod) {
        continue
      }

      await this.updateIsActivatedByOwnerId(checkout.ownerId, false)
    }
  }

  async isOperatorSponsoredQuotaExceeded (context: ExecutionContext, requestConfig: AxiosRequestConfig) {
    const request = context.switchToHttp().getRequest()
    const bundlerProvider = request.query?.provider ?? BundlerProvider.ETHERSPOT
    if (bundlerProvider !== BundlerProvider.PIMLICO) {
      return false
    }

    const paymaster = requestConfig.data?.params?.[0]?.paymaster
    if (!paymaster) {
      return false
    }

    const operatorUser = await callMSFunction(this.dataLayerClient, 'get-operator-by-api-key', request.query.apiKey)
      .catch(e => {
        this.logger.log(`get-operator-by-api-key failed: ${JSON.stringify(e)}`)
      })
    if (!operatorUser) {
      return true
    }
    const { operator } = operatorUser
    if (!operator) {
      return true
    }
    if (operator.isActivated) {
      return false
    }

    const freePlanLimit = 1000
    const startDate = startOfMonth(new Date()).toISOString()
    const sponsoredTransactions = await callMSFunction(this.dataLayerClient, 'sponsored-transactions-count', { apiKey: request.query.apiKey, startDate })
      .catch(e => {
        this.logger.log(`sponsored-transactions-count failed: ${JSON.stringify(e)}`)
      })
    if (sponsoredTransactions > freePlanLimit) {
      return true
    }

    return false
  }

  async createChargeBridge (auth0Id: string, createChargeBridgeDto: CreateChargeBridgeDto) {
    try {
      const user = await this.usersService.findOneByAuth0Id(auth0Id)
      if (!user) {
        throw new HttpException('User not found', HttpStatus.NOT_FOUND)
      }

      const operatorWallet = await this.findWalletOwner(user._id)
      if (!operatorWallet) {
        throw new HttpException('Operator wallet not found.', HttpStatus.NOT_FOUND)
      }

      const chargePaymentsApiUrl = this.configService.get('CHARGE_PAYMENTS_API_URL')
      const chargePaymentsApiKey = this.configService.get('CHARGE_PAYMENTS_API_KEY')
      const chargeBridgeResponse = await axios.post(
        `${chargePaymentsApiUrl}/payments/bridge/create-new?apiKey=${chargePaymentsApiKey}`,
        {
          chainId: createChargeBridgeDto.chainId,
          token: 'FUSE',
          amount: createChargeBridgeDto.amount,
          destinationWallet: operatorWallet.smartWalletAddress,
          receiveToken: 'WFUSE'
        }
      )

      const chargeBridge = await this.chargeBridgeModel.create({
        ...chargeBridgeResponse.data,
        ownerId: user._id
      })
      return {
        walletAddress: chargeBridge.walletAddress,
        startTime: chargeBridge.startTime,
        endTime: chargeBridge.endTime
      }
    } catch (error) {
      this.logger.error(`Failed to create charge bridge: ${error.message}`)
      throw error
    }
  }
}
