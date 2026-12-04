import { Body, Controller, Module, Post } from '@nestjs/common';
import { CalculatorService, PbbCalcInput } from './calculator.service';

@Controller('api/calculator')
export class CalculatorController {
  constructor(private readonly calculatorService: CalculatorService) {}

  @Post('pbb')
  calculatePbb(@Body() body: PbbCalcInput) {
    return this.calculatorService.calculatePbb(body);
  }
}

@Module({
  controllers: [CalculatorController],
  providers: [CalculatorService],
  exports: [CalculatorService],
})
export class CalculatorModule {}
