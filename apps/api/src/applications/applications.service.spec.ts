import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ApplicationsService } from './applications.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { DomainEventsService } from '../events/domain-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { SYSTEM_TENANT_ID } from '../auth/tenant.decorator';

describe('ApplicationsService', () => {
  let service: ApplicationsService;
  let prisma: {
    tenant: {
      findUnique: jest.Mock;
    };
    application: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    auditLog: {
      create: jest.Mock;
    };
    deploymentLog: {
      findMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      tenant: {
        findUnique: jest.fn(),
      },
      application: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      deploymentLog: {
        findMany: jest.fn(),
      },
      $transaction: jest.fn((cb: (tx: typeof prisma) => unknown) => cb(prisma)),
    };
    service = new ApplicationsService(
      {} as EntitlementsService,
      { publish: jest.fn().mockResolvedValue(undefined) } as unknown as DomainEventsService,
      prisma as unknown as PrismaService,
    );
  });

  it('allows saving and redeploying a Node source app with health settings', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app-1', tenantId: 'tenant-a', runtime: 'nodejs', dockerImage: null,
      port: 3000, healthPath: '/api/health', withPostgres: false,
      withMariaDb: false, withRedis: false, workerCommand: null,
    });
    const redeploy = jest.spyOn(service, 'redeploy').mockImplementation(async () => {
      expect(prisma.application.update).not.toHaveBeenCalled();
      return { id: 'app-1', status: 'pending' } as any;
    });
    const env = { DATABASE_URL: 'postgresql://example.invalid/demo' };
    await expect(service.updateEnvVars('app-1', 'tenant-a', env, true)).resolves.toMatchObject({ status: 'pending' });
    expect(redeploy).toHaveBeenCalledWith('app-1', 'tenant-a', env);
    expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(env.DATABASE_URL);
  });

  it('does not save environment variables when redeploy preflight fails', async () => {
    prisma.application.findUnique.mockResolvedValue({ id: 'app-1', tenantId: 'tenant-a', runtime: 'nodejs', port: 3000, healthPath: '/health' });
    jest.spyOn(service, 'redeploy').mockRejectedValue(new ForbiddenException('preflight rejected'));
    await expect(service.updateEnvVars('app-1', 'tenant-a', { KEY: 'value' }, true)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.application.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('saves encrypted environment and queues redeploy for a Node source app', async () => {
    const app = {
      id: 'app-1', tenantId: 'tenant-a', name: 'source-app', runtime: 'nodejs',
      dockerImage: null, githubRepo: null, aiFiles: [{ path: 'index.js', content: 'existing source' }],
      port: 3000, healthPath: '/api/health', workerCommand: null,
      withPostgres: false, withMariaDb: false, withRedis: false,
    };
    prisma.application.findUnique.mockResolvedValue(app);
    prisma.tenant.findUnique.mockResolvedValue({ subscriptionStatus: 'active' });
    prisma.application.update.mockResolvedValue({ ...app, status: 'pending' });
    const env = { DATABASE_URL: 'postgresql://example.invalid/demo' };
    await expect(service.updateEnvVars('app-1', 'tenant-a', env, true)).resolves.toMatchObject({ status: 'pending' });
    expect(prisma.application.update).toHaveBeenCalledTimes(1);
    const update = prisma.application.update.mock.calls[0][0].data;
    expect(update.status).toBe('pending');
    expect(JSON.stringify(update.envVars)).not.toContain(env.DATABASE_URL);
    expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(env.DATABASE_URL);
  });

  it('does not persist env vars for a suspended tenant requesting redeploy', async () => {
    prisma.application.findUnique.mockResolvedValue({ id: 'app-1', tenantId: 'tenant-a', runtime: 'nodejs', port: 3000, healthPath: '/health' });
    prisma.tenant.findUnique.mockResolvedValue({ subscriptionStatus: 'suspended' });
    await expect(service.updateEnvVars('app-1', 'tenant-a', { KEY: 'value' }, true)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.application.update).not.toHaveBeenCalled();
  });

  it('rejects reserved environment overrides on an image workload even when not redeploying', async () => {
    prisma.application.findUnique.mockResolvedValue({ id: 'app-1', tenantId: 'tenant-a', runtime: 'nodejs', dockerImage: 'ghcr.io/acme/app:1', withPostgres: true });
    await expect(service.updateEnvVars('app-1', 'tenant-a', { DATABASE_URL: 'postgresql://example.invalid/demo' }, false)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.application.update).not.toHaveBeenCalled();
  });

  it('rejects invalid custom domains before provisioning', async () => {
    await expect(
      service.create(
        'tenant-1',
        'example',
        'nodejs',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'not a domain',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts and normalizes valid custom domains on update', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      tenantId: 'tenant-1',
    });
    prisma.application.findFirst = jest.fn().mockResolvedValue(null);
    prisma.application.update.mockResolvedValue({
      id: 'app_1',
      customDomain: 'app.example.com',
    });

    const res = await service.updateCustomDomain('app_1', 'tenant-1', 'https://App.Example.com/');
    expect(res).toEqual({ success: true, customDomain: 'app.example.com' });
    expect(prisma.application.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'app_1' },
        data: expect.objectContaining({ customDomain: 'app.example.com' }),
      }),
    );
  });

  it('rejects colliding custom domains on update', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      tenantId: 'tenant-1',
    });
    prisma.application.findFirst = jest.fn().mockResolvedValue({
      id: 'app_other',
      customDomain: 'app.example.com',
    });

    await expect(
      service.updateCustomDomain('app_1', 'tenant-1', 'app.example.com'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects colliding normalized app names before consuming quota', async () => {
    const entitlements = { consumeApplicationSlot: jest.fn() };
    const guarded = new ApplicationsService(
      entitlements as unknown as EntitlementsService,
      {} as DomainEventsService,
      prisma as unknown as PrismaService,
    );
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-b',
      subscriptionStatus: 'active',
    });
    prisma.application.findMany.mockResolvedValue([{ name: 'My App' }]);

    await expect(
      guarded.create('tenant-b', 'my-app', 'nodejs'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(entitlements.consumeApplicationSlot).not.toHaveBeenCalled();
  });

  it('scopes listings to the authenticated tenant', async () => {
    prisma.application.findMany.mockResolvedValue([]);
    await service.findAll('pending', undefined, 'tenant-a');
    expect(prisma.application.findMany).toHaveBeenCalledWith({
      where: { status: 'pending', tenantId: 'tenant-a' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('lets the agent list across tenants', async () => {
    prisma.application.findMany.mockResolvedValue([]);
    await service.findAll('pending', undefined, SYSTEM_TENANT_ID);
    expect(prisma.application.findMany).toHaveBeenCalledWith({
      where: { status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('omits secret env var values from tenant listings', async () => {
    prisma.application.findMany.mockResolvedValue([
      { id: 'app-1', tenantId: 'tenant-a', name: 'one', envVars: { DB_PASSWORD: 'hunter2' } },
      { id: 'app-2', tenantId: 'tenant-a', name: 'two', envVars: null },
    ]);
    const apps = await service.findAll(undefined, undefined, 'tenant-a');
    expect(apps).toHaveLength(2);
    for (const app of apps) {
      expect(app).not.toHaveProperty('envVars');
    }
    expect(JSON.stringify(apps)).not.toContain('hunter2');
    expect(apps[0]).toMatchObject({ id: 'app-1', name: 'one' });
  });

  it('keeps env var values for the agent so it can provision', async () => {
    prisma.application.findMany.mockResolvedValue([
      { id: 'app-1', tenantId: 'tenant-a', name: 'one', envVars: { DB_PASSWORD: 'hunter2' } },
    ]);
    const apps = await service.findAll('running', undefined, SYSTEM_TENANT_ID);
    expect(apps[0]).toHaveProperty('envVars', { DB_PASSWORD: 'hunter2' });
  });

  it.each(['pending', 'provisioning', 'running'])(
    'gives the agent plaintext env vars for %s apps stored encrypted',
    async (status) => {
      const vault = (service as unknown as { secretVault: { encrypt: (d: Record<string, string>, c: string) => unknown } }).secretVault;
      const stored = vault.encrypt({ DB_PASSWORD: 'hunter2' }, 'application:tenant-a:app-1');
      prisma.application.findMany.mockResolvedValue([
        { id: 'app-1', tenantId: 'tenant-a', name: 'one', envVars: stored },
      ]);
      const apps = await service.findAll(status, undefined, SYSTEM_TENANT_ID);
      // An encrypted envelope here would be written into the workload's .env.
      expect(apps[0]).toHaveProperty('envVars', { DB_PASSWORD: 'hunter2' });
    },
  );

  it('audits environment reads without storing an environment value in the audit record', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app-1',
      tenantId: 'tenant-a',
      envVars: { DATABASE_PASSWORD: 'not-for-audit-logs' },
    });

    const result = await service.getEnvVars('app-1', 'tenant-a', 'operator-a');

    expect(result.envVars).toEqual({ DATABASE_PASSWORD: 'not-for-audit-logs' });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: 'tenant-a',
        action: 'APPLICATION_ENV_READ',
        resourceId: 'app-1',
        metadata: { actorTenantId: 'operator-a', keyCount: 1 },
      },
    });
    expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain('not-for-audit-logs');
  });

  it("rejects delete of another tenant's application", async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      tenantId: 'tenant-b',
    });
    await expect(service.remove('app_1', 'tenant-a')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects a worker without an image before consuming quota', async () => {
    const entitlements = { consumeApplicationSlot: jest.fn() };
    const guarded = new ApplicationsService(
      entitlements as unknown as EntitlementsService,
      {} as DomainEventsService,
      prisma as unknown as PrismaService,
    );
    await expect(
      guarded.create(
        'tenant-a',
        'signaldesk',
        'nodejs' as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined, // customDomain
        undefined, // dockerImage
        undefined, // envVars
        'node dist/worker.js', // workerCommand
        true,
        true,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(entitlements.consumeApplicationSlot).not.toHaveBeenCalled();
  });

  it('rejects delete of a missing application', async () => {
    prisma.application.findUnique.mockResolvedValue(null);
    await expect(
      service.remove('app_missing', 'tenant-a'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not invent a healthy log entry when the agent has not sent evidence', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      tenantId: 'tenant-a',
      status: 'running',
    });
    prisma.deploymentLog.findMany.mockResolvedValue([]);

    await expect(service.getLogs('app_1', 'tenant-a')).resolves.toEqual([]);
    expect(prisma.deploymentLog.findMany).toHaveBeenCalledWith({
      where: { applicationId: 'app_1' },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  });

  it('keeps the approved static manifest after the initial GitHub write completes', async () => {
    const files = [
      { path: 'public/index.html', content: '<h1>AetherPress</h1>' },
      { path: 'public/app.js', content: 'console.log("ready")' },
      { path: 'server.mjs', content: '/* runtime source */' },
    ];
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      status: 'pending',
      githubRepo: 'https://github.com/example/aetherpress.git',
      commitMessage: 'aetherhost-ai-pending: Initial AetherHost source',
      aiFiles: files,
    });
    prisma.application.update.mockResolvedValue({ id: 'app_1', status: 'running' });

    await service.updateStatus('app_1', 'running');

    expect(prisma.application.update).toHaveBeenCalledWith({
      where: { id: 'app_1' },
      data: { status: 'running', commitMessage: null },
    });
  });

  it('rejects an invalid container image on updateDockerImage', async () => {
    prisma.application.findUnique.mockResolvedValue({
      id: 'app_1',
      tenantId: 'tenant-a',
      runtime: 'docker',
      status: 'running',
    });

    await expect(
      service.updateDockerImage('app_1', 'tenant-a', 'invalid/../image:latest'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('updates container image and triggers provisioning event', async () => {
    const publishMock = jest.fn().mockResolvedValue(undefined);
    const domainEvents = { publish: publishMock } as unknown as DomainEventsService;
    const testPrisma = {
      ...prisma,
      deploymentLog: { create: jest.fn().mockResolvedValue({}) },
      application: {
        ...prisma.application,
        findUnique: jest.fn().mockResolvedValue({
          id: 'app_1',
          tenantId: 'tenant-a',
          runtime: 'docker',
          status: 'running',
        }),
        update: jest.fn().mockResolvedValue({
          id: 'app_1',
          dockerImage: 'ghcr.io/org/app:v2.0.0',
          status: 'pending',
        }),
      },
    };

    const s = new ApplicationsService(
      {} as EntitlementsService,
      domainEvents,
      testPrisma as unknown as PrismaService,
    );

    const result = await s.updateDockerImage('app_1', 'tenant-a', 'ghcr.io/org/app:v2.0.0', true);

    expect(result.success).toBe(true);
    expect(result.dockerImage).toBe('ghcr.io/org/app:v2.0.0');
    expect(result.status).toBe('pending');
    expect(testPrisma.application.update).toHaveBeenCalledWith({
      where: { id: 'app_1' },
      data: { dockerImage: 'ghcr.io/org/app:v2.0.0', status: 'pending' },
    });
    expect(publishMock).toHaveBeenCalled();
  });
});
