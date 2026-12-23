import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentActor, Platforms, Roles } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import {
  CreateUserDto,
  DeviceListResponse,
  PeopleQuery,
  PersonListResponse,
  ReasonDto,
  UpdateUserDto,
  UserPageResponse,
  UserQuery,
  UserResponse,
  UserWithPasswordResponse,
} from './dto/users.dto';
import { UsersService } from './users.service';

/** Daftar orang untuk dipilih di perjalanan & serah terima; semua role, web & Android. */
@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class PeopleController {
  constructor(private readonly users: UsersService) {}

  @Get('handover-recipients')
  @ApiOperation({
    operationId: 'users_people',
    summary: 'Pilihan orang (anggota perjalanan / penerima serah terima)',
  })
  @ApiOkResponse({ type: PersonListResponse })
  async people(@CurrentActor() actor: Actor, @Query() q: PeopleQuery): Promise<PersonListResponse> {
    return { data: await this.users.people(actor, q) };
  }
}

/** Manajemen user: khusus SA, hanya di web (BR-33, F-USR-01..05). */
@ApiTags('users')
@ApiBearerAuth()
@Roles('SUPER_ADMIN')
@Platforms('WEB')
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @ApiOperation({ operationId: 'users_list', summary: 'Daftar user' })
  @ApiOkResponse({ type: UserPageResponse })
  list(@Query() q: UserQuery): Promise<UserPageResponse> {
    return this.users.list(q);
  }

  @Post()
  @ApiOperation({ operationId: 'users_create', summary: 'Tambah user (kata sandi sementara dibuat sistem)' })
  @ApiCreatedResponse({ type: UserWithPasswordResponse })
  async create(@CurrentActor() actor: Actor, @Body() dto: CreateUserDto): Promise<UserWithPasswordResponse> {
    return { data: await this.users.create(actor, dto) };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'users_get', summary: 'Detail user' })
  @ApiOkResponse({ type: UserResponse })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<UserResponse> {
    return { data: await this.users.get(id) };
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'users_update', summary: 'Ubah data atau role user' })
  @ApiOkResponse({ type: UserResponse })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserDto,
  ): Promise<UserResponse> {
    return { data: await this.users.update(actor, id, dto) };
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'users_deactivate', summary: 'Nonaktifkan user (semua sesi dicabut)' })
  @ApiOkResponse({ type: UserResponse })
  async deactivate(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UserResponse> {
    return { data: await this.users.deactivate(actor, id) };
  }

  @Post(':id/activate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'users_activate', summary: 'Aktifkan kembali user' })
  @ApiOkResponse({ type: UserResponse })
  async activate(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UserResponse> {
    return { data: await this.users.activate(actor, id) };
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'users_resetPassword',
    summary: 'Reset kata sandi (kata sandi sementara baru)',
  })
  @ApiOkResponse({ type: UserWithPasswordResponse })
  async resetPassword(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UserWithPasswordResponse> {
    return { data: await this.users.resetPassword(actor, id) };
  }

  @Post(':id/reset-totp')
  @HttpCode(200)
  @ApiOperation({ operationId: 'users_resetTotp', summary: 'Reset kode keamanan (alasan wajib, N14)' })
  @ApiOkResponse({ type: UserResponse })
  async resetTotp(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
  ): Promise<UserResponse> {
    return { data: await this.users.resetTotp(actor, id, dto.reason) };
  }

  @Get(':id/devices')
  @ApiOperation({ operationId: 'users_devices', summary: 'Perangkat terdaftar user' })
  @ApiOkResponse({ type: DeviceListResponse })
  async devices(@Param('id', ParseUUIDPipe) id: string): Promise<DeviceListResponse> {
    return { data: await this.users.devices(id) };
  }

  @Delete(':id/devices/:deviceId')
  @HttpCode(204)
  @ApiOperation({ operationId: 'users_revokeDevice', summary: 'Cabut perangkat user' })
  async revokeDevice(
    @CurrentActor() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ) {
    await this.users.revokeDevice(actor, id, deviceId);
  }
}
