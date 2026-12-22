import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { isAdminRole } from '../auth/access-policy';
import type { AuthenticatedRequest } from '../auth/session.guard';
import { ChatFeedbackService } from './chat-feedback.service';

@Controller('api/feedback')
export class ChatFeedbackController {
  constructor(private readonly chatFeedbackService: ChatFeedbackService) {}

  private requireActorId(req: AuthenticatedRequest): string {
    if (!req.authContext?.user?.id) {
      throw new UnauthorizedException(
        'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.',
      );
    }
    return req.authContext.user.id;
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  submitFeedback(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    return this.chatFeedbackService.submitFeedback(this.requireActorId(req), body);
  }

  @Get('mine')
  listMyFeedback(@Req() req: AuthenticatedRequest) {
    return this.chatFeedbackService.listMyFeedback(this.requireActorId(req));
  }

  @Patch(':id')
  updateFeedback(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.chatFeedbackService.updateFeedback(this.requireActorId(req), id, body);
  }

  @Delete(':id')
  withdrawFeedback(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.chatFeedbackService.withdrawFeedback(this.requireActorId(req), id);
  }
}

@Controller('api/admin/feedback')
export class AdminChatFeedbackController {
  constructor(private readonly chatFeedbackService: ChatFeedbackService) {}

  private requireAdminActorId(req: AuthenticatedRequest): string {
    if (!req.authContext?.user?.id) {
      throw new UnauthorizedException(
        'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.',
      );
    }
    if (!isAdminRole(req.authContext.user.role)) {
      throw new ForbiddenException(
        'Akses pemantauan Evaluasi AI terbatas untuk Administrator aktif.',
      );
    }
    return req.authContext.user.id;
  }

  @Get()
  listAdminFeedback(
    @Req() req: AuthenticatedRequest,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
    @Query('answer_version') answerVersion?: string,
    @Query('theme') theme?: string,
    @Query('vote') vote?: string,
    @Query('origin') origin?: string,
  ) {
    return this.chatFeedbackService.listAdminFeedback(this.requireAdminActorId(req), {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      answerVersion,
      theme,
      vote,
      origin,
    });
  }

  @Get(':id')
  getAdminFeedbackDetail(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.chatFeedbackService.getAdminFeedbackDetail(this.requireAdminActorId(req), id);
  }
}
