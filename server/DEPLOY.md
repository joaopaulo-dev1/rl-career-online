# Deploy do Servidor Dedicado — RL Career Online v2.0

O servidor dedicado (`server/server.js`) roda em qualquer provedor com Docker ou Node.js >= 22.

## Opção A — Fly.io (Região São Paulo `gru`, menor ping para o Brasil)

```bash
cd server
fly launch --copy-config --no-deploy
fly volumes create rl_career_data --region gru --size 1
fly deploy
```
Endereço gerado: `https://rl-career-online-server.fly.dev` (HTTPS/WSS automático).

## Opção B — Railway (1 clique pelo GitHub)

1. Crie um projeto no Railway conectando o repositório `rl-career-online`.
2. Em **Settings → Root Directory**, defina `server` (o Railway detecta `server/Dockerfile` automaticamente).
3. Adicione um **Volume** montado em `/data`.
4. Gere um domínio público em **Settings → Networking → Generate Domain**.

## Opção C — Render (usando `render.yaml` na raiz)

1. No Render, clique em **New → Blueprint** e aponte para o repositório `rl-career-online`.
2. O arquivo `render.yaml` na raiz já configura o Docker, porta `8787`, healthcheck `/health` e disco persistente `/data`.

## Opção D — VPS Linux (Oracle Cloud, Hetzner, DigitalOcean, Contabo)

```bash
cd server
docker compose up -d --build
```
- **Por IP direto**: libere a porta `8787/tcp` no firewall e use `http://IP-DA-VPS:8787`.
- **Com domínio + HTTPS/WSS automático**: edite `server/Caddyfile` com o seu domínio, descomente o serviço `caddy` em `server/docker-compose.yml` e rode `docker compose up -d`.

---

## Como fazer o Hub conectar automaticamente ao seu Servidor Dedicado

Depois do deploy, teste `https://SEU-SERVIDOR/health` no navegador.
Em seguida, basta colocar a URL em `client/online/config.json`:

```json
{
  "version": "2.0.0",
  "dedicatedServerUrl": "https://SEU-SERVIDOR"
}
```

Ao aplicar o patch (`client/Aplicar-Online.bat`), o RL Career Hub de todos os jogadores já abrirá **conectado automaticamente** ao seu servidor dedicado.
