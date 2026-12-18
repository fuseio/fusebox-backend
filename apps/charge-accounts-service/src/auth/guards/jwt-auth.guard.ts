import { Injectable } from '@nestjs/common'
import { AuthGuard } from '@nestjs/passport'
import { operatorJwtString } from '@app/accounts-service/operators/operators.constants'
import { accountsAuth0JwtStrategy } from '@app/accounts-service/auth/jwt.strategy'

@Injectable()
export class JwtAuthGuard extends AuthGuard([accountsAuth0JwtStrategy, operatorJwtString]) {}
