import { HttpAdapterHost, NestFactory } from '@nestjs/core'
import { AccountsModule } from '@app/accounts-service/accounts.module'
import { Logger, ValidationPipe, VersioningType } from '@nestjs/common'
import Helmet from 'helmet'
import { TcpOptions } from '@nestjs/microservices'
import { tcpServer } from '@app/common/utils/tcp-transport'
import { AllExceptionsFilter } from '@app/common/exceptions/all-exceptions.filter'
import { accountsServiceLoggerContext } from '@app/common/constants/microservices.constants'
import { setupSwagger } from '@app/accounts-service/common/utils/swagger/setup-swagger'
import cookieParser from 'cookie-parser'
import { ConfigService } from '@nestjs/config'

async function bootstrap () {
  const app = await NestFactory.create(AccountsModule, { rawBody: true })
  const configService = app.get(ConfigService)
  const consoleDappFuseOrVercelUrl = /^https:\/\/console[-.a-zA-Z0-9]*\.(fuse\.io|vercel\.app)$/

  const microServiceOptions: TcpOptions = tcpServer(process.env.ACCOUNTS_HOST, process.env.ACCOUNTS_TCP_PORT, { retryAttempts: 5, retryDelay: 3000 })

  app.use(Helmet())
  app.use(cookieParser())
  app.setGlobalPrefix('accounts')
  app.enableCors({
    origin: configService.get('CONSOLE_DAPP_URL') || consoleDappFuseOrVercelUrl,
    credentials: true
  })
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true
    })
  )
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1'
  })

  const httpAdapterHost = app.get(HttpAdapterHost)
  const logger = new Logger(accountsServiceLoggerContext)
  app.useGlobalFilters(new AllExceptionsFilter(httpAdapterHost, logger))
  app.connectMicroservice(microServiceOptions, { inheritAppConfig: true })
  await app.startAllMicroservices()

  setupSwagger(app)

  await app.listen(process.env.ACCOUNTS_PORT)
}
bootstrap()
