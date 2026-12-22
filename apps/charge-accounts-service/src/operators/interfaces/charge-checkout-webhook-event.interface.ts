import { Equals, IsMongoId, IsString, Matches } from 'class-validator'
import { ChargeCheckoutPaymentStatus } from './charge-checkout.interface'

export class ChargeCheckoutWebhookEvent {
  @IsMongoId()
    sessionId: string

  @Equals(ChargeCheckoutPaymentStatus.PAID)
    paymentStatus: string

  @IsString()
  @Matches(/^\d{1,20}(?:\.\d{1,18})?$/)
    totalAmount: string
}
