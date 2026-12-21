import { NotificationsService } from '@app/api-service/notifications/notifications.service'
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common'
import { ApiKeysService } from '@app/api-service/api-keys/api-keys.service'
import { isEmpty } from 'lodash'

@Injectable()
export class IsApiKeyProjectMatchGuard implements CanActivate {
  constructor (
    private apiKeysService: ApiKeysService,
    private notificationService: NotificationsService
  ) { }

  async canActivate (context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest()
    const { query }: { query: { apiKey: string } } = request
    const { params }: { params: {projectId: string, webhookId: string } } = request
    const { body } : { body: { projectId: string, webhookId: string } } = request

    if (typeof query?.apiKey !== 'string' || !query.apiKey) return false

    const projectIds = [params?.projectId, body?.projectId].filter(id => id !== undefined)
    const webhookIds = [params?.webhookId, body?.webhookId].filter(id => id !== undefined)
    if ([...projectIds, ...webhookIds].some(id => typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))) {
      return false
    }
    if (new Set(projectIds.map(id => id.toLowerCase())).size > 1 || new Set(webhookIds.map(id => id.toLowerCase())).size > 1) {
      return false
    }

    let projectId = projectIds[0]?.toLowerCase()
    const webhookId = webhookIds[0]
    if (webhookId) {
      const webhook = await this.notificationService.getWebhook(webhookId)

      if (!webhook?.projectId) {
        return false
      }
      const ownerProjectId = String(webhook.projectId).toLowerCase()
      if (projectId && projectId !== ownerProjectId) {
        return false
      }
      projectId = ownerProjectId
    }

    if (!projectId) return false

    const projectApiKey = await this.apiKeysService.findOne({
      publicKey: query?.apiKey,
      projectId
    })

    if (!isEmpty(projectApiKey)) {
      return true
    }
    return false
  }
}
