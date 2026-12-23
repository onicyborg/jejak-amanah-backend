import { Body, Controller, Get, HttpCode, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AccountSetup, CurrentActor, Platforms, Public } from '../../common/auth/access';
import type { Actor } from '../../common/auth/actor';
import { AuthService } from './auth.service';
import {
  BackupCodesResponse,
  ChangePasswordDto,
  LoginDto,
  LoginResultResponse,
  LoginTotpDto,
  MeResponse,
  RefreshDto,
  SessionResponse,
  SetModeDto,
  TotpCodeDto,
  TotpSetupResponse,
} from './dto/auth.dto';

const client = (req: Request) => ({ ip: req.ip ?? null, userAgent: req.header('user-agent') ?? null });

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({ operationId: 'auth_login', summary: 'Login (nomor HP/username + kata sandi)' })
  @ApiOkResponse({ type: LoginResultResponse })
  async login(@Body() dto: LoginDto, @Req() req: Request): Promise<LoginResultResponse> {
    return { data: await this.auth.login(dto.identifier, dto.password, dto.device, client(req)) };
  }

  @Public()
  @Post('login/totp')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'auth_loginTotp',
    summary: 'Login langkah 2: kode keamanan atau kode cadangan',
  })
  @ApiOkResponse({ type: SessionResponse })
  async loginTotp(@Body() dto: LoginTotpDto, @Req() req: Request): Promise<SessionResponse> {
    return { data: await this.auth.loginTotp(dto.challengeId, dto.totpCode, client(req)) };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ operationId: 'auth_refresh', summary: 'Tukar refresh token (dirotasi setiap dipakai)' })
  @ApiOkResponse({ type: SessionResponse })
  async refresh(@Body() dto: RefreshDto, @Req() req: Request): Promise<SessionResponse> {
    return { data: await this.auth.refresh(dto.refreshToken, client(req)) };
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(204)
  @ApiOperation({ operationId: 'auth_logout', summary: 'Keluar dari perangkat ini' })
  @ApiNoContentResponse()
  logout(@CurrentActor() actor: Actor) {
    return this.auth.logout(actor);
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Post('logout-all')
  @HttpCode(204)
  @ApiOperation({ operationId: 'auth_logoutAll', summary: 'Keluar dari semua perangkat' })
  @ApiNoContentResponse()
  logoutAll(@CurrentActor() actor: Actor) {
    return this.auth.logoutAll(actor);
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Post('change-password')
  @HttpCode(204)
  @ApiOperation({ operationId: 'auth_changePassword', summary: 'Ganti kata sandi' })
  @ApiNoContentResponse()
  changePassword(@CurrentActor() actor: Actor, @Body() dto: ChangePasswordDto) {
    return this.auth.changePassword(actor, dto.currentPassword, dto.newPassword);
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Post('totp/setup')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'auth_totpSetup',
    summary: 'Mulai setup kode keamanan (QR Google Authenticator)',
  })
  @ApiOkResponse({ type: TotpSetupResponse })
  async totpSetup(@CurrentActor() actor: Actor): Promise<TotpSetupResponse> {
    return { data: await this.auth.totpSetup(actor) };
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Post('totp/activate')
  @HttpCode(200)
  @ApiOperation({ operationId: 'auth_totpActivate', summary: 'Aktifkan kode keamanan → 10 kode cadangan' })
  @ApiOkResponse({ type: BackupCodesResponse })
  async totpActivate(@CurrentActor() actor: Actor, @Body() dto: TotpCodeDto): Promise<BackupCodesResponse> {
    return { data: { backupCodes: await this.auth.totpActivate(actor, dto.totpCode) } };
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ operationId: 'auth_me', summary: 'Profil, role, mode aktif, dan izin efektif' })
  @ApiOkResponse({ type: MeResponse })
  async me(@CurrentActor() actor: Actor): Promise<MeResponse> {
    return { data: await this.auth.me(actor) };
  }

  @AccountSetup()
  @ApiBearerAuth()
  @Platforms('ANDROID')
  @Put('mode')
  @ApiOperation({
    operationId: 'auth_setMode',
    summary: 'SA di Android: pilih/ganti mode peran perangkat ini',
  })
  @ApiOkResponse({ type: MeResponse })
  async setMode(@CurrentActor() actor: Actor, @Body() dto: SetModeDto): Promise<MeResponse> {
    return { data: await this.auth.setMode(actor, dto.mode) };
  }
}
