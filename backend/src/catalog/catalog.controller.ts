import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUserGuard, StaffGuard } from '../accounts/current-user';
import { type Availability, CatalogService, type Hotel } from './catalog.service';
import { type Closing, ClosingService } from './closing.service';

@Controller('v1')
export class CatalogController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly closing: ClosingService,
  ) {}

  @Get('hotels')
  async hotels(): Promise<{ items: Hotel[] }> {
    return { items: await this.catalog.hotels() };
  }

  @Get('room-types/:id/availability')
  availability(
    @Param('id') id: string,
    @Query('from') from: unknown,
    @Query('to') to: unknown,
  ): Promise<Availability> {
    return this.catalog.availability(id, from, to);
  }

  @Post('room-types/:id/close')
  @HttpCode(200)
  @UseGuards(CurrentUserGuard, StaffGuard)
  close(@Param('id') id: string, @Body() body: unknown): Promise<Closing> {
    return this.closing.close(id, body);
  }
}
