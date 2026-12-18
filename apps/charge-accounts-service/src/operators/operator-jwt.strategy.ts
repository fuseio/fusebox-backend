import { Injectable, UnauthorizedException } from '@nestjs/common'
import { PassportStrategy } from '@nestjs/passport'
import { ExtractJwt, Strategy } from 'passport-jwt'
import { operatorAccessTokenAudience, operatorJwtString, operatorTokenIssuer } from '@app/accounts-service/operators/operators.constants'
import { ConfigService } from '@nestjs/config'
import { Request } from 'express'

@Injectable()
export class OperatorJwtStrategy extends PassportStrategy(Strategy, operatorJwtString) {
  constructor (
    private readonly configService: ConfigService
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        OperatorJwtStrategy.extractJwtFromCookies
      ]),
      // OperatorsModule is also imported by the API and smart-wallets services.
      // Only Accounts receives the operator signing key; fail closed elsewhere.
      secretOrKeyProvider: (_request, _token, done) => {
        const secret = configService.get<string>('OPERATOR_ACCESS_JWT_SECRET')
        if (!secret) return done(new Error('Operator access signing key is unavailable'))
        done(null, secret)
      },
      algorithms: ['HS256'],
      issuer: operatorTokenIssuer,
      audience: operatorAccessTokenAudience
    })
  }

  private static extractJwtFromCookies (request: Request): string | undefined {
    return request.cookies?.operator_access_token
  }

  validate (payload: { sub?: string; exp?: number }): unknown {
    if (typeof payload?.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number') {
      throw new UnauthorizedException('Invalid operator access token')
    }
    return payload
  }
}
