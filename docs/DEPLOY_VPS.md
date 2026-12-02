# Deploy VPS - SolarZap (Docker + Caddy)

Data: 2026-02-28

## 1) Pre-requisitos (Ubuntu 22.04+)
```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg lsb-release
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
  $(. /etc/os-release && echo \"$VERSION_CODENAME\") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER
```

Logout/login apos `usermod`, ou rode com `sudo`.

## 2) Firewall
```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status
```

## 3) DNS
Criar os registros `A` apontando para o mesmo `IP_PUBLICO_DA_VPS`:
- `solarzap.arkanlabs.com.br`
- `crm.solarzap.com.br`
- `app.solarzap.com.br`

Aguarde propagacao antes do SSL automatico do Caddy.

## 4) Copiar repo para VPS
```bash
sudo mkdir -p /opt/solarzap
sudo chown -R $USER:$USER /opt/solarzap
cd /opt/solarzap
git clone <URL_DO_REPO> .
```

## 5) Variaveis de ambiente de producao
```bash
cd /opt/solarzap
cp .env.production.example .env.production
nano .env.production
```

Preencher no minimo:
- `SOLARZAP_DOMAINS=solarzap.arkanlabs.com.br, crm.solarzap.com.br, app.solarzap.com.br`
- `CADDY_EMAIL=seu-email@dominio.com`
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

## 6) Subir stack
```bash
cd /opt/solarzap
docker compose --env-file .env.production -f docker-compose.vps.yml up -d --build
docker compose -f docker-compose.vps.yml ps
```

## 7) Verificacao
1. HTTP por IP:
```bash
curl -I http://IP_PUBLICO_DA_VPS
```
2. HTTPS por dominio:
```bash
curl -I https://solarzap.arkanlabs.com.br
curl -I https://crm.solarzap.com.br
curl -I https://app.solarzap.com.br
```
3. Login manual no app e carga de dashboard.

## 8) Pos-deploy Supabase Auth
No Supabase Dashboard (`Authentication -> URL Configuration`):
- `Site URL`: `https://solarzap.arkanlabs.com.br`
- `Redirect URLs`: adicionar os dominios:
  - `https://solarzap.arkanlabs.com.br`
  - `https://crm.solarzap.com.br`
  - `https://app.solarzap.com.br`

## 9) Deploy com Portainer
Se voce gerencia a VPS com Portainer, siga [DEPLOY_PORTAINER.md](./DEPLOY_PORTAINER.md).

### Landing pages dos clientes

Ative o wildcard uma vez no mesmo serviço que hospeda o SolarZap.

1. Aplique a migração `20261124120000_tenant_landing_pages.sql` e publique a Edge Function `tenant-landing` no mesmo projeto Supabase usado pelo app. O `verify_jwt = false` permite a rota pública. A função verifica o JWT e a função de cada membro da organização nas operações administrativas.
2. Na zona DNS de `solarzap.com.br`, crie `*.solarzap.com.br` com o mesmo destino do SolarZap na VPS. Mantenha os registros explícitos dos domínios existentes.
3. Emita um certificado para `*.solarzap.com.br` com validação DNS-01. Copie `Caddyfile.landing.example` para `caddy-landing/public.caddy` e disponibilize o certificado e a chave como `caddy-landing/fullchain.pem` e `caddy-landing/privkey.pem` no host. Proteja a chave e recarregue o Caddy no hook de renovação.
4. Monte `caddy-landing` em `/etc/caddy/landing:ro` e configure `SOLARZAP_LANDING_UPSTREAM` com a URL do Supabase do app. O Compose deste repositório já define ambos. No Portainer, replique essas opções na stack existente usando um caminho absoluto no host.
5. Valide `https://<subdomínio>/.well-known/solarzap-landing`. A resposta deve conter o próprio hostname. Antes de publicar, a raiz deve responder HTTP 404. Em **Minha Empresa → Landing Page**, salve, visualize e publique. Confirme HTTP 200 na raiz e verifique o lead e o compromisso no CRM usando uma empresa de homologação.

Se o Traefik já termina o HTTPS na VPS, carregue o certificado wildcard nele. Adicione um roteador para os subdomínios de cliente no serviço SolarZap existente com prioridade inferior à dos domínios explícitos. Preserve o `Host` até o Caddy. Se o upstream do Traefik usa HTTP, declare `http://*.solarzap.com.br` no arquivo importado pelo Caddy e retire a diretiva `tls` desse arquivo.

Na VPS do SolarZap, o roteador `solarzap-landing` aponta para o serviço `solarzap-svc`. O Caddy usa endereços HTTP explícitos para o CRM e um endereço wildcard para as landing pages. O Traefik lê o wildcard pelo provedor de arquivo, com a configuração em `/etc/traefik/solarzap-wildcard.yml` e a cadeia e a chave em secrets do Swarm. Para renovar com DNS-01 manual, valide o novo TXT e substitua os dois secrets por versões novas com os mesmos nomes de montagem antes de verificar o HTTPS em um subdomínio de teste.

## 10) Rollback rapido
```bash
cd /opt/solarzap
docker compose -f docker-compose.vps.yml down
git fetch --tags
git checkout <tag_ou_commit_estavel>
docker compose --env-file .env.production -f docker-compose.vps.yml up -d --build
```

## 11) Comandos de operacao
```bash
docker compose -f docker-compose.vps.yml logs -f web
docker compose -f docker-compose.vps.yml restart web
docker compose -f docker-compose.vps.yml down
```
