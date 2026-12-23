import { Module } from '@nestjs/common';
import { PeopleController, UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({ controllers: [PeopleController, UsersController], providers: [UsersService] })
export class UsersModule {}
