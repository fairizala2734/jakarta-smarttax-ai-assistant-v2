import { Module } from '@nestjs/common';
import { QualityController } from './quality.controller';
import { QualityRepository } from './quality.repository';
import { QualityService } from './quality.service';

@Module({
  controllers: [QualityController],
  providers: [QualityRepository, QualityService],
  exports: [QualityRepository, QualityService],
})
export class QualityModule {}
