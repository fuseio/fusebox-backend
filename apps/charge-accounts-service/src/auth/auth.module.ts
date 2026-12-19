import { Module } from '@nestjs/common'
import { PassportModule } from '@nestjs/passport'
import { UsersModule } from '@app/accounts-service/users/users.module'
import { accountsAuth0JwtStrategy, JwtStrategy } from '@app/accounts-service/auth/jwt.strategy'
import { AuthController } from '@app/accounts-service/auth/auth.controller'
import { JwtModule } from '@nestjs/jwt'

@Module({
  imports: [
    UsersModule,
    PassportModule.register({ defaultStrategy: accountsAuth0JwtStrategy }),
    JwtModule.register({})
  ],
  providers: [JwtStrategy],
  exports: [PassportModule, JwtModule],
  controllers: [AuthController]
})
export class AuthModule {}
