import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Param,
  Body,
  Query,
  Header,
  ForbiddenException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Runtime } from '@aetherhost/domain';
import { ApplicationsService } from './applications.service';
import { GithubAppService } from './github-app.service';
import { createAetherPressLaunchpadFiles } from './aetherpress-launchpad.template';
import { CreateApplicationDto } from './dto/create-application.dto';
import { CreateAetherPressLaunchpadDto } from './dto/create-aetherpress-launchpad.dto';
import { InspectRepositoryDto } from './dto/inspect-repository.dto';
import { GithubAppCallbackDto } from './dto/github-app.dto';
import {
  AddApplicationLogDto,
  UpdateApplicationStatusDto,
  UpdateEnvVarsDto,
  RedeployApplicationDto,
  UpdateCustomDomainDto,
  UpdateDockerImageDto,
} from './dto/update-application.dto';
import { ActorTenantId, TenantId, SYSTEM_TENANT_ID } from '../auth/tenant.decorator';
import { Public } from '../auth/public.decorator';

@Controller('v1/applications')
export class ApplicationsController {
  constructor(
    private readonly applicationsService: ApplicationsService,
    @Optional() private readonly githubAppService?: GithubAppService,
  ) {}

  @Public()
  @Get('preview/:safeName')
  @Header('Cache-Control', 'no-store')
  getPreviewBySafeName(@Param('safeName') safeName: string) {
    return this.applicationsService.findPreviewBySafeName(safeName);
  }

  @Post()
  create(@TenantId() tenantId: string, @Body() body: CreateApplicationDto) {
    if (tenantId === SYSTEM_TENANT_ID) {
      const configuredTenantId = process.env.DEFAULT_SYSTEM_TENANT_ID?.trim();
      if (!configuredTenantId) {
        throw new ForbiddenException(
          'System agent cannot create applications without DEFAULT_SYSTEM_TENANT_ID configured',
        );
      }
      tenantId = configuredTenantId;
    }
    return this.applicationsService.create(
      tenantId,
      body.name,
      body.runtime,
      body.githubRepo,
      body.dockerCompose,
      body.aiFiles,
      body.githubRepoName,
      body.githubRepoDescription,
      body.customDomain,
      body.dockerImage,
      body.envVars,
      body.workerCommand,
      body.withPostgres,
      body.withMariaDb,
      body.withRedis,
      body.port,
      body.healthPath,
      body.workloadMemoryMb,
    );
  }

  @Post('templates/aetherpress-launchpad')
  createAetherPressLaunchpad(
    @TenantId() tenantId: string,
    @ActorTenantId() actorTenantId: string,
    @Body() body: CreateAetherPressLaunchpadDto,
  ) {
    if (tenantId === SYSTEM_TENANT_ID) {
      const configuredTenantId = process.env.DEFAULT_SYSTEM_TENANT_ID?.trim();
      if (!configuredTenantId) {
        throw new ForbiddenException('System agent cannot create applications without DEFAULT_SYSTEM_TENANT_ID configured');
      }
      tenantId = configuredTenantId;
    }

    // This is a founder-owned showcase workload, not a customer template.
    // Check both the authenticated actor and effective tenant so an unrelated
    // administrator cannot create it by impersonating the owner workspace.
    const demoOwnerTenantId = process.env.AETHERPRESS_DEMO_OWNER_TENANT_ID?.trim();
    if (!demoOwnerTenantId) {
      throw new ForbiddenException('The AetherPress demo is not enabled for this workspace');
    }
    if (actorTenantId !== demoOwnerTenantId || tenantId !== demoOwnerTenantId) {
      throw new ForbiddenException('The AetherPress demo is available only to its owner workspace');
    }

    const name = `aetherpress-launchpad-${Date.now().toString(36)}`;
    return this.applicationsService.create(
      tenantId,
      name,
      Runtime.NODEJS,
      undefined,
      undefined,
      createAetherPressLaunchpadFiles(body?.wordpressSiteUrl),
      name,
      'AetherPress Launchpad: WordPress editorial companion for the AetherHost × Spacefast demo',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      false,
    );
  }

  @Get('github/repositories')
  @Header('Cache-Control', 'no-store')
  listGithubRepositories(
    @TenantId() tenantId: string,
    @Query('q') query?: string,
  ) {
    if (tenantId === SYSTEM_TENANT_ID) {
      throw new ForbiddenException('System agent cannot list tenant GitHub repositories');
    }
    if (!this.githubAppService) {
      throw new ServiceUnavailableException('GitHub integration service is unavailable');
    }
    return this.githubAppService.listRepositoriesForTenant(tenantId, query);
  }

  @Post('github/app/install-url')
  @Header('Cache-Control', 'no-store')
  createGithubAppInstallUrl(@TenantId() tenantId: string) {
    if (tenantId === SYSTEM_TENANT_ID) {
      throw new ForbiddenException('System agent cannot install GitHub Apps');
    }
    if (!this.githubAppService) {
      throw new ServiceUnavailableException('GitHub integration service is unavailable');
    }
    return this.githubAppService.createInstallUrl(tenantId);
  }

  @Post('github/app/callback')
  @Header('Cache-Control', 'no-store')
  completeGithubAppCallback(
    @TenantId() tenantId: string,
    @Body() body: GithubAppCallbackDto,
  ) {
    if (tenantId === SYSTEM_TENANT_ID) {
      throw new ForbiddenException('System agent cannot complete GitHub App installation');
    }
    if (!this.githubAppService) {
      throw new ServiceUnavailableException('GitHub integration service is unavailable');
    }
    return this.githubAppService.completeInstallation(
      tenantId,
      body.installationId,
      body.state,
    );
  }

  @Delete('github/app')
  @Header('Cache-Control', 'no-store')
  disconnectGithubApp(@TenantId() tenantId: string) {
    if (tenantId === SYSTEM_TENANT_ID) {
      throw new ForbiddenException('System agent cannot disconnect GitHub Apps');
    }
    if (!this.githubAppService) {
      throw new ServiceUnavailableException('GitHub integration service is unavailable');
    }
    return this.githubAppService.disconnectInstallation(tenantId);
  }

  @Post('inspect-repository')
  inspectRepository(
    @TenantId() tenantId: string,
    @Body() body: InspectRepositoryDto,
  ) {
    return this.applicationsService.inspectRepository(tenantId, body.githubRepo);
  }

  @Get()
  @Header('Cache-Control', 'no-store') // Crucial: prevents GitHub OAuth tokens injected for the system agent from being cached
  findAll(
    @TenantId() tenantId: string,
    @Query('status') status?: string,
    @Query('runtime') runtime?: string,
  ) {
    return this.applicationsService.findAll(status, runtime, tenantId);
  }

  @Delete(':id/hard')
  hardDelete(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.applicationsService.hardDelete(id, tenantId);
  }

  @Delete(':id')
  remove(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.applicationsService.remove(id, tenantId);
  }

  @Patch(':id/status')
  updateStatusPatch(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateApplicationStatusDto,
  ) {
    if (tenantId !== SYSTEM_TENANT_ID) {
      throw new ForbiddenException('Only system agent can update status directly');
    }
    return this.applicationsService.updateStatus(id, body.status);
  }

  @Get(':id/logs')
  @Header('Cache-Control', 'no-store')
  getLogs(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.applicationsService.getLogs(id, tenantId);
  }

  @Get(':id/timeline')
  getTimeline(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.applicationsService.getTimeline(id, tenantId);
  }

  @Get(':id/domain-status')
  getDomainStatus(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.applicationsService.getDomainStatus(id, tenantId);
  }

  @Post(':id/logs')
  async addLog(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: AddApplicationLogDto,
  ) {
    if (tenantId !== SYSTEM_TENANT_ID) {
      throw new ForbiddenException('Only system agent can push logs');
    }
    return this.applicationsService.addLog(id, body.log);
  }

  @Get(':id/env')
  getEnvVars(
    @TenantId() tenantId: string,
    @ActorTenantId() actorTenantId: string,
    @Param('id') id: string,
  ) {
    return this.applicationsService.getEnvVars(id, tenantId, actorTenantId);
  }

  @Patch(':id/env')
  updateEnvVars(
    @TenantId() tenantId: string,
    @ActorTenantId() actorTenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateEnvVarsDto,
  ) {
    return this.applicationsService.updateEnvVars(
      id,
      tenantId,
      body.envVars || {},
      body.redeploy ?? true,
      actorTenantId,
    );
  }

  @Patch(':id/domain')
  updateCustomDomain(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateCustomDomainDto,
  ) {
    return this.applicationsService.updateCustomDomain(
      id,
      tenantId,
      body.customDomain ?? null,
    );
  }

  @Patch(':id/image')
  updateDockerImage(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateDockerImageDto,
  ) {
    return this.applicationsService.updateDockerImage(
      id,
      tenantId,
      body.dockerImage,
      body.redeploy ?? true,
    );
  }

  @Post(':id/redeploy')
  redeploy(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body?: RedeployApplicationDto,
  ) {
    return this.applicationsService.redeploy(
      id,
      tenantId,
      body?.envVars,
      body?.dockerImage,
    );
  }
}
