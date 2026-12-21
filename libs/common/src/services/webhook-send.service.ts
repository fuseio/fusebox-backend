import { HttpService } from '@nestjs/axios'
import { HttpException, Injectable, Logger } from '@nestjs/common'
import { catchError, lastValueFrom, map } from 'rxjs'
import { AxiosRequestConfig, AxiosResponse } from 'axios'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { callbackHeaders, getCallbackPurpose } from './webhook-callback-auth'
import { parseWebhookUrl, publicWebhookLookup, UNSAFE_WEBHOOK_DESTINATION, UnsafeWebhookDestinationException } from './webhook-destination'

@Injectable()
export default class WebhookSendService {
  private readonly logger = new Logger(WebhookSendService.name)
  // Match the Node global agents' connection reuse while validating every new socket.
  private readonly httpAgent = new HttpAgent({ lookup: publicWebhookLookup, keepAlive: true, timeout: 5000 })
  private readonly httpsAgent = new HttpsAgent({ lookup: publicWebhookLookup, keepAlive: true, timeout: 5000 })

  constructor (
    private readonly httpService: HttpService
  ) { }

  async sendData (webhookEvent: any, externalWebHookUrl?: string) {
    const webhookUrl = parseWebhookUrl(externalWebHookUrl || webhookEvent.webhook.webhookUrl).href

    const postBody = externalWebHookUrl
      ? webhookEvent
      : {
          ...webhookEvent.eventData,
          projectId: webhookEvent.projectId,
          direction: webhookEvent.direction,
          addressType: webhookEvent.addressType
        }

    const headers: Record<string, any> = {
      'Content-Type': 'application/json'
    }

    const purpose = getCallbackPurpose(webhookUrl, externalWebHookUrl ? undefined : webhookEvent.webhook, webhookEvent.projectId)
    const data = purpose ? JSON.stringify(postBody) : postBody
    if (purpose) Object.assign(headers, callbackHeaders(purpose, data))

    const requestConfig: AxiosRequestConfig = {
      method: 'post',
      url: webhookUrl,
      data,
      headers,
      timeout: 3000,
      // A redirect or an implicit proxy could bypass the destination checked by the agent.
      maxRedirects: 0,
      proxy: false,
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent
    }

    return lastValueFrom(this.httpService
      .request(
        requestConfig
      )
      .pipe(
        map((axiosResponse: AxiosResponse) => {
          this.logger.log(`Sent webhook to ${webhookUrl} with data: ${JSON.stringify(postBody)}`)
          return axiosResponse
        })
      )
      .pipe(
        catchError(e => {
          if (e?.code === UNSAFE_WEBHOOK_DESTINATION) {
            throw new UnsafeWebhookDestinationException()
          }
          const errorReason = e?.response?.data?.error ||
            e?.response?.data?.errors?.message || ''

          throw new HttpException(
            `${e?.response?.statusText}: ${JSON.stringify(errorReason)}`,
            e?.response?.status
          )
        })
      )
    )
  }
}
