import { CanActivate, ExecutionContext, Injectable, RawBodyRequest, UnauthorizedException } from '@nestjs/common'
import { Request } from 'express'
import { CALLBACK_SIGNATURE_HEADER, CALLBACK_TIMESTAMP_HEADER, CallbackPurpose, verifyCallback } from '../services/webhook-callback-auth'

abstract class WebhookCallbackGuard implements CanActivate {
  protected abstract readonly purpose: CallbackPurpose

  canActivate (context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RawBodyRequest<Request>>()
    if (!verifyCallback(process.env.WEBHOOK_CALLBACK_SIGNING_SECRET, this.purpose, request.headers[CALLBACK_TIMESTAMP_HEADER], request.headers[CALLBACK_SIGNATURE_HEADER], request.rawBody)) {
      throw new UnauthorizedException('Invalid webhook callback signature')
    }
    return true
  }
}

@Injectable()
export class TokenTransfersCallbackGuard extends WebhookCallbackGuard {
  protected readonly purpose = 'token-transfers' as const
}

@Injectable()
export class PaymasterFundCallbackGuard extends WebhookCallbackGuard {
  protected readonly purpose = 'paymaster-fund' as const
}
