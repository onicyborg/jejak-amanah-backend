import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { SkipVersionCheck } from '../../common/app-version/version.guard';
import { Public } from '../../common/auth/access';
import { SettingsService } from '../../common/settings/settings.service';

export class AppVersionDto {
  @ApiProperty({ example: '1.0.0', description: 'Di bawah versi ini aplikasi wajib diperbarui (426)' })
  minVersion!: string;

  @ApiProperty({ example: '1.0.0', description: 'Versi terbaru, untuk banner "Versi baru tersedia"' })
  latestVersion!: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Tautan unduh APK terbaru' })
  downloadUrl!: string | null;
}

class AppVersionResponse {
  @ApiProperty({ type: AppVersionDto }) data!: AppVersionDto;
}

/** Info versi untuk cek pembaruan APK (keputusan D6, SRS §8.2). */
@ApiTags('app')
@Public()
@SkipVersionCheck()
@Controller('app')
export class AppInfoController {
  constructor(private readonly settings: SettingsService) {}

  @Get('version')
  @ApiOperation({ operationId: 'app_version', summary: 'Versi aplikasi Android minimum & terbaru' })
  @ApiOkResponse({ type: AppVersionResponse })
  async version(): Promise<AppVersionResponse> {
    const [minVersion, latestVersion, downloadUrl] = await Promise.all([
      this.settings.get('min_app_version'),
      this.settings.get('latest_app_version'),
      this.settings.get('app_download_url'),
    ]);
    return { data: { minVersion, latestVersion, downloadUrl } };
  }
}
