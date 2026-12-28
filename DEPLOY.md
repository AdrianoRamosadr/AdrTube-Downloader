# Servidor Node Persistente — AdrTube Downloader

O projeto já roda como servidor Node 22 persistente (`node server.ts`), sem o limite de 60 segundos da Vercel Hobby, pronto para downloads longos de **1 GB ou mais** com `ffmpeg`, `python3` e `yt-dlp` já incluídos no container.

## Variáveis de ambiente

Configure no painel da hospedagem (nunca suba `.env` no Git):

- `APP_URL`: URL pública final do site (ex.: `https://seu-dominio.com`) — usada no `sitemap.xml`.
- `YT_DLP_COOKIES`: conteúdo completo do seu arquivo `cookies.txt` (formato Netscape) para liberar extração do YouTube em IPs de datacenter.
- `YT_DLP_PROXY` *(opcional)*: proxy residencial/HTTP caso o IP do servidor sofra bloqueio ou HTTP 403 do YouTube.

## Como subir

### Railway
1. Conecte o repositório no Railway — o arquivo `railway.json` ativa o `Dockerfile` e o healthcheck `/api/health` automaticamente.
2. Adicione as variáveis acima em **Variables**.
3. Faça o deploy e gere o domínio público em **Settings → Networking**.

### Render
1. Crie um **Blueprint** apontando para este repositório (`render.yaml`).
2. Preencha `APP_URL`, `YT_DLP_COOKIES` (e `YT_DLP_PROXY` se usar).
3. O serviço já usa `/api/health` e fica sempre ativo no plano `starter`.

### Fly.io
1. Rode `fly launch --no-deploy` (ou mantenha o `fly.toml` ajustando o nome do app se desejar).
2. Configure os segredos: `fly secrets set APP_URL="https://..." YT_DLP_COOKIES="$(cat cookies.txt)"`.
3. Rode `fly deploy`.

### Docker / VPS (Coolify, DigitalOcean, Oracle, etc.)
```bash
docker build -t adrtube-downloader .
docker run -d --name adrtube -p 3000:3000 --restart unless-stopped \
  -e APP_URL="https://seu-dominio.com" \
  -e YT_DLP_COOKIES="$(cat cookies.txt)" \
  adrtube-downloader
```

A saúde do servidor pode ser monitorada em `GET /api/health` (`{"status":"ok"}`).

> O arquivo `vercel.json` foi mantido intacto caso você queira continuar usando a Vercel, mas para vídeos de 1 GB+ recomende-se apontar o domínio para o servidor Node persistente acima.
