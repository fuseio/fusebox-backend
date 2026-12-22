import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common'
import { UsersService } from '@app/accounts-service/users/users.service'

@Injectable()
export class IsCreatorOwnerGuard implements CanActivate {
  constructor (private usersService: UsersService) { }

  async canActivate (context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest()
    const ownerId = request.body?.ownerId
    const auth0Id = request?.user?.sub
    if (!auth0Id || typeof ownerId !== 'string' || !/^[a-f0-9]{24}$/i.test(ownerId)) return false
    const userById = await this.usersService.findOne(ownerId)

    if (!userById || auth0Id !== userById.auth0Id) return false

    return true
  }
}
