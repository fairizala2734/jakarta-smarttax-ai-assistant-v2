import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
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
import { QualityService } from './quality.service';

@Controller('api/admin/quality')
export class QualityController {
  constructor(private readonly qualityService: QualityService) {}

  private requireAdminActorId(req: AuthenticatedRequest): string {
    if (!req.authContext?.user?.id) {
      throw new UnauthorizedException(
        'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.',
      );
    }
    if (!isAdminRole(req.authContext.user.role)) {
      throw new ForbiddenException('Akses Quality Lab terbatas untuk Administrator aktif.');
    }
    return req.authContext.user.id;
  }

  @Get('status')
  getStatus(@Req() req: AuthenticatedRequest) {
    return this.qualityService.getStatus(this.requireAdminActorId(req));
  }

  @Get('cases')
  listCases(
    @Req() req: AuthenticatedRequest,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
    @Query('include_archived') includeArchived?: string,
    @Query('search') search?: string,
    @Query('theme') theme?: string,
    @Query('origin') origin?: string,
    @Query('profile') profile?: string,
    @Query('model') model?: string,
    @Query('build_id') buildId?: string,
    @Query('verdict') verdict?: string,
    @Query('from_date') fromDate?: string,
    @Query('to_date') toDate?: string,
  ) {
    return this.qualityService.listCases(this.requireAdminActorId(req), {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      includeArchived: includeArchived === 'true' || includeArchived === '1',
      search,
      theme,
      origin,
      profile,
      model,
      buildId,
      verdict,
      fromDate,
      toDate,
    });
  }

  @Get('cases/:id')
  getCaseDetail(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.qualityService.getCaseDetail(this.requireAdminActorId(req), id);
  }

  @Post('cases')
  @HttpCode(HttpStatus.CREATED)
  createCase(
    @Req() req: AuthenticatedRequest,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.createCase(
      this.requireAdminActorId(req),
      body,
      idempotencyKey,
    );
  }

  @Patch('cases/:id')
  @HttpCode(HttpStatus.OK)
  updateCase(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.updateCase(
      this.requireAdminActorId(req),
      id,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/archive')
  @HttpCode(HttpStatus.OK)
  archiveCase(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.archiveCase(
      this.requireAdminActorId(req),
      id,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/restore')
  @HttpCode(HttpStatus.OK)
  restoreCase(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.restoreCase(
      this.requireAdminActorId(req),
      id,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/runs')
  @HttpCode(HttpStatus.CREATED)
  addRun(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.addRun(
      this.requireAdminActorId(req),
      id,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/runs/:runId/assessments')
  @HttpCode(HttpStatus.CREATED)
  addAssessment(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.addAssessment(
      this.requireAdminActorId(req),
      id,
      runId,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/runs/:runId/feedbacks')
  @HttpCode(HttpStatus.CREATED)
  addFeedback(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.addFeedback(
      this.requireAdminActorId(req),
      id,
      runId,
      body,
      idempotencyKey,
    );
  }

  @Patch('cases/:id/feedbacks/:feedbackId/categories')
  @HttpCode(HttpStatus.OK)
  updateFeedbackCategories(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('feedbackId') feedbackId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.updateFeedbackCategories(
      this.requireAdminActorId(req),
      id,
      feedbackId,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/runs/:runId/corrections')
  @HttpCode(HttpStatus.CREATED)
  addCorrection(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.addCorrection(
      this.requireAdminActorId(req),
      id,
      runId,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/corrections/:correctionId/revoke')
  @HttpCode(HttpStatus.OK)
  revokeCorrection(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('correctionId') correctionId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.revokeCorrection(
      this.requireAdminActorId(req),
      id,
      correctionId,
      body,
      idempotencyKey,
    );
  }

  @Post('cases/:id/comparisons')
  @HttpCode(HttpStatus.CREATED)
  addComparison(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.qualityService.addComparison(
      this.requireAdminActorId(req),
      id,
      body,
      idempotencyKey,
    );
  }
}
