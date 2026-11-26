import type { FastifyInstance } from 'fastify';

// GET /v1/app-config: no login. The app compares its own version with minVersion[platform] and sends the member to storeUrls[platform].
export function registerAppConfigRoutes(app: FastifyInstance): void {
  app.get('/v1/app-config', async () => {
    const { minVersion, storeUrls } = app.deps.config;
    return { minVersion: { ios: minVersion.ios, android: minVersion.android }, storeUrls: { ios: storeUrls.ios, android: storeUrls.android } };
  });
}
