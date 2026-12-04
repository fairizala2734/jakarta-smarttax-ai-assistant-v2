import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { redactPiiForLogs } from './prompt-security.util';

/**
 * Prevents internal stack traces, SQL errors, and filesystem paths from leaking
 * in HTTP responses (OWASP A05:2021 Security Misconfiguration, ISO/IEC 27001 A.8.26).
 */
@Catch()
export class GlobalSecurityExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalSecurityExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = (res.getHeader('X-Request-Id') as string) || 'unknown';

    if (res.headersSent) return;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'object' && body !== null) {
        res.status(status).json({
          ...body,
          request_id: requestId,
        });
      } else {
        res.status(status).json({
          statusCode: status,
          message: String(body),
          request_id: requestId,
        });
      }
      return;
    }

    const rawMsg = exception instanceof Error ? exception.message : String(exception);
    this.logger.error(
      `Unhandled error [${requestId}] ${req.method} ${req.path}: ${redactPiiForLogs(rawMsg).slice(0, 240)}`,
    );

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'internal_server_error',
      message: 'Terjadi kesalahan internal pada server. Gunakan ID penelusuran untuk pemeriksaan log.',
      request_id: requestId,
    });
  }
}
