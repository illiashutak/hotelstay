import { Controller, Get, Param, Query } from '@nestjs/common';
import { type Availability, CatalogService, type Hotel } from './catalog.service';

@Controller('v1')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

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
}
