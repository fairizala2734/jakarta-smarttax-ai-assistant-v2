import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { AppRole } from './access-policy';
import { AuthService } from './auth.service';
import type { AuthenticatedRequest } from './session.guard';

@Controller('api/admin')
export class AdminUsersController {
  constructor(private readonly authService: AuthService) {}

  private actorId(req: AuthenticatedRequest): string {
    if (!req.authContext) throw new UnauthorizedException();
    return req.authContext.user.id;
  }

  @Get('users')
  async listUsers() {
    const users = await this.authService.adminListUsers();
    return { users };
  }

  @Post('users')
  @HttpCode(HttpStatus.CREATED)
  async createUser(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      name: string;
      username: string;
      email: string;
      unit_kerja?: string | null;
      role?: AppRole;
    },
  ) {
    return this.authService.adminCreateUserAccount(this.actorId(req), body);
  }

  @Post('users/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveUser(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const user = await this.authService.adminApproveUser(this.actorId(req), id);
    return { user };
  }

  @Post('users/:id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectUser(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const user = await this.authService.adminRejectUser(this.actorId(req), id);
    return { user };
  }

  @Post('users/:id/disable')
  @HttpCode(HttpStatus.OK)
  async disableUser(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const user = await this.authService.adminSetUserDisabled(this.actorId(req), id, true);
    return { user };
  }

  @Post('users/:id/enable')
  @HttpCode(HttpStatus.OK)
  async enableUser(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const user = await this.authService.adminSetUserDisabled(this.actorId(req), id, false);
    return { user };
  }

  @Post('users/:id/role')
  @HttpCode(HttpStatus.OK)
  async setUserRole(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: { role: AppRole },
  ) {
    const user = await this.authService.adminSetUserRole(this.actorId(req), id, body.role);
    return { user };
  }

  @Post('users/:id/reset-password-token')
  @HttpCode(HttpStatus.OK)
  async issueResetToken(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.authService.adminIssuePasswordResetToken(this.actorId(req), id);
  }

  @Post('users/:id/revoke-sessions')
  @HttpCode(HttpStatus.OK)
  async revokeUserSessions(@Param('id') id: string) {
    return this.authService.adminRevokeUserSessions(id);
  }

  @Get('invitations')
  async listInvitations() {
    const invitations = await this.authService.adminListInvitations();
    return { invitations };
  }

  @Post('invitations')
  @HttpCode(HttpStatus.CREATED)
  async createInvitation(
    @Req() req: AuthenticatedRequest,
    @Body() body: { email: string; role?: AppRole; expires_hours?: number },
  ) {
    return this.authService.adminCreateInvitation(this.actorId(req), body);
  }
}
