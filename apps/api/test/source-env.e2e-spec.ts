import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ApplicationsController } from '../src/applications/applications.controller';
import { ApplicationsService } from '../src/applications/applications.service';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { DomainEventsService } from '../src/events/domain-events.service';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Disposable Node source environment update (HTTP integration)', () => {
  let server: INestApplication;
  const original = {
    id: 'disposable-app', tenantId: 'test-tenant', name: 'disposable', runtime: 'nodejs',
    status: 'running', dockerImage: null, githubRepo: null, workerCommand: null,
    aiFiles: [{ path: 'index.js', content: 'existing test source' }],
    port: 3000, healthPath: '/api/health', withPostgres: false,
    withMariaDb: false, withRedis: false,
  };
  let row: Record<string, unknown>;
  const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
    row = { ...row, ...data };
    return row;
  });
  const publish = jest.fn().mockResolvedValue(undefined);
  const audit = jest.fn().mockResolvedValue({});
  const prisma = {
    application: { findUnique: jest.fn(async () => row), update },
    tenant: { findUnique: jest.fn().mockResolvedValue({ subscriptionStatus: 'active' }) },
    auditLog: { create: audit },
  };

  beforeAll(async () => {
    const service = new ApplicationsService(
      {} as EntitlementsService,
      { publish } as unknown as DomainEventsService,
      prisma as unknown as PrismaService,
    );
    const module = await Test.createTestingModule({
      controllers: [ApplicationsController],
      providers: [{ provide: ApplicationsService, useValue: service }],
    }).compile();
    server = module.createNestApplication();
    // This test isolates validation and update behavior. It does not test the
    // production authentication integration or access a customer account.
    server.use((req: { tenantId: string }, _res: unknown, next: () => void) => {
      req.tenantId = 'test-tenant'; next();
    });
    server.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await server.init();
  });

  beforeEach(() => { row = { ...original }; update.mockClear(); publish.mockClear(); audit.mockClear(); });
  afterAll(async () => { await server.close(); });

  it('saves a harmless variable and queues a redeploy without an image', async () => {
    const response = await request(server.getHttpServer())
      .patch('/v1/applications/disposable-app/env')
      .send({ envVars: { DEMO_VALUE: 'non-secret-fixture' }, redeploy: true })
      .expect(200);
    expect(response.body.status).toBe('pending');
    expect(update).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(row.envVars)).not.toContain('non-secret-fixture');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('non-secret-fixture');
  });

  it('does not modify the disposable app when its tenant is suspended', async () => {
    prisma.tenant.findUnique.mockResolvedValueOnce({ subscriptionStatus: 'suspended' });
    await request(server.getHttpServer())
      .patch('/v1/applications/disposable-app/env')
      .send({ envVars: { DEMO_VALUE: 'non-secret-fixture' }, redeploy: true })
      .expect(403);
    expect(update).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
