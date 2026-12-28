import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import { createApiApp } from './server/app.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST?.trim() || '0.0.0.0';

async function startServer() {
  const app = createApiApp();
  app.set('trust proxy', 1);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: false }));
    app.all('/api/*', (_req, res) => {
      res.status(404).json({ error: 'Rota da API não encontrada.' });
    });
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`AdrTube Downloader rodando em http://${HOST}:${PORT}`);
  });

  // Allow long-running 1GB+ video streams without Node's default 5-minute request timeout
  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 65_000;
  // Slightly above common 60s reverse-proxy idle timeouts to avoid sporadic 502s
  server.keepAliveTimeout = 65_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Recebido ${signal}, encerrando servidor com segurança...`);
    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 15_000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('Rejeição assíncrona não tratada:', reason);
  });
}

startServer().catch((err) => {
  console.error('Erro fatal ao iniciar o servidor:', err);
  process.exit(1);
});
