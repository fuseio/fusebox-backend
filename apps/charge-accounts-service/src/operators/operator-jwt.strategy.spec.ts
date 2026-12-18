import { ConfigService } from '@nestjs/config'
import { JwtService, JwtSignOptions } from '@nestjs/jwt'
import { Request } from 'express'
import { OperatorJwtStrategy } from './operator-jwt.strategy'
import { operatorAccessTokenAudience, operatorRefreshTokenAudience, operatorTokenIssuer } from './operators.constants'

describe('OperatorJwtStrategy', () => {
  const operatorSecret = 'test-operator-access-signing-key'
  const walletSecret = 'test-smart-wallet-signing-key'
  const subject = '0x1111111111111111111111111111111111111111'
  const jwt = new JwtService()
  const accessOptions: JwtSignOptions = {
    secret: operatorSecret,
    algorithm: 'HS256',
    issuer: operatorTokenIssuer,
    audience: operatorAccessTokenAudience,
    expiresIn: 600
  }

  function authenticate (token: string, accessSecret = operatorSecret): Promise<boolean> {
    const strategy = new OperatorJwtStrategy(new ConfigService({
      OPERATOR_ACCESS_JWT_SECRET: accessSecret,
      SMART_WALLETS_JWT_SECRET: walletSecret
    }))

    return new Promise(resolve => {
      Object.assign(strategy, {
        success: () => resolve(true),
        fail: () => resolve(false),
        error: () => resolve(false)
      })
      strategy.authenticate({ cookies: { operator_access_token: token } } as unknown as Request)
    })
  }

  it('accepts a valid operator access token', async () => {
    const token = jwt.sign({ sub: subject }, accessOptions)
    await expect(authenticate(token)).resolves.toBe(true)
  })

  it('rejects a smart-wallet token whose subject is an operator', async () => {
    const token = jwt.sign({
      sub: subject,
      info: { ownerAddress: '0x2222222222222222222222222222222222222222' },
      channels: ['walletAction']
    }, { secret: walletSecret, expiresIn: 600 })
    await expect(authenticate(token)).resolves.toBe(false)
    // Reject even if a deployment accidentally reuses the same signing key.
    await expect(authenticate(token, walletSecret)).resolves.toBe(false)
  })

  it('rejects a wallet-signed token even if it carries operator claims', async () => {
    const token = jwt.sign({ sub: subject }, { ...accessOptions, secret: walletSecret })
    await expect(authenticate(token)).resolves.toBe(false)
  })

  it('rejects a refresh token even if signed with the access key', async () => {
    const token = jwt.sign({ sub: subject }, { ...accessOptions, audience: operatorRefreshTokenAudience })
    await expect(authenticate(token)).resolves.toBe(false)
  })

  it('rejects a token without an expiration', async () => {
    const withoutExpiration = { ...accessOptions }
    delete withoutExpiration.expiresIn
    const token = jwt.sign({ sub: subject }, withoutExpiration)
    await expect(authenticate(token)).resolves.toBe(false)
  })

  it('rejects operator tokens when the operator signing key is absent', async () => {
    const token = jwt.sign({ sub: subject }, accessOptions)
    await expect(authenticate(token, '')).resolves.toBe(false)
  })
})
