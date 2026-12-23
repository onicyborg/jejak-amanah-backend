import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { TripsModule } from '../trips/trips.module';
import { BoxesController } from './boxes.controller';
import { BoxesService } from './boxes.service';

@Module({
  imports: [MediaModule, TripsModule],
  controllers: [BoxesController],
  providers: [BoxesService],
  exports: [BoxesService],
})
export class BoxesModule {}
