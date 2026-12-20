# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.png)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padrao.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (para rodar os testes E2E do Playwright no host)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais e tokens de autenticação.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (FFmpeg) — container `video-worker`: mesma base de código da API, entrypoint próprio (`src/worker.ts`); consome a fila, extrai metadados com ffprobe, gera o thumbnail com ffmpeg e varre uploads abandonados.
- **Object Storage** (MinIO, compatível com S3) — bucket privado `streamtube` com o arquivo original e o thumbnail de cada vídeo (`videos/{id}/...`).
- **Message Queue** (BullMQ + Redis) — filas `video-processing` e `video-maintenance`.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + PostgreSQL + Mailpit + Redis + MinIO + Video Worker)

```bash
cd nestjs-project

# Copie o .env.example para .env na primeira vez
# Sobe API, banco, Mailpit, Redis, MinIO (cria o bucket) e o worker de vídeos
docker compose up -d

# Instala dependências (apenas na primeira vez)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Redis (fila BullMQ) | `localhost:6379` |
| MinIO (API S3 / console) | http://localhost:9000 / http://localhost:9001 (credenciais `S3_ACCESS_KEY`/`S3_SECRET_KEY` do `.env`) |
| Video Worker | sem porta — `docker compose logs video-worker` |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (veja .env.example)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end). Testes de integração/e2e rodam com `--runInBand`.

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base** e **Fase 02 — Autenticação** estão concluídas (backend + frontend). **Fase 03 — Upload e Processamento de Vídeos** está concluída no backend (o frontend da fase não faz parte deste desafio).

### Upload e processamento de vídeos (Fase 03)

O vídeo (até 10GB) vai **direto do navegador para o storage**, em partes, por URLs pré-assinadas: nenhum byte de vídeo passa pela API. A API cria o rascunho, assina as partes e, na conclusão, enfileira o processamento. O worker extrai os metadados (ffprobe), gera o thumbnail (ffmpeg) e marca o vídeo como `ready` ou `failed`.

Ciclo de status: `uploading` → `processing` → `ready` | `failed` (retentativa com backoff exponencial, 3 tentativas; formato não suportado falha sem retentar; upload abandonado vira `failed` pela varredura agendada).

Endpoints da API (todos exigem JWT e só atendem o dono do vídeo; `:publicId` é o id curto da URL única):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /videos` | Cria o rascunho e inicia o upload multipart (201) |
| `POST /videos/:publicId/upload/parts` | Assina URLs de upload das partes (200) |
| `GET /videos/:publicId/upload/parts` | Lista as partes já enviadas, para retomar o upload (200) |
| `POST /videos/:publicId/upload/complete` | Conclui o multipart e enfileira o processamento (202) |
| `GET /videos/:publicId` | Status, metadados e URL do thumbnail (200) |
| `GET /videos/:publicId/stream` | URL de reprodução (o storage responde `Range` com 206) (200) |
| `GET /videos/:publicId/download` | URL de download com `Content-Disposition: attachment` (200) |

Formatos aceitos: `video/mp4` (vídeo H.264 ou AV1) e `video/webm` (vídeo VP8, VP9 ou AV1). O tipo declarado é validado no início do upload e o conteúdo real é conferido pelo ffprobe no worker.

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

## 🛠️ Estrutura do Projeto

```
green-field-ia-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── decisions/                       # Documentos de decisão técnica (research)
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Upload e processamento de vídeos (context, validation, library-refs, plano, progress)
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── videos/                      # Entidade, endpoints, upload, processor e varredura
│   │   ├── storage/                     # Cliente S3 (interno + público para URLs assinadas)
│   │   ├── queue/                       # BullMQ: filas, jobs e opções
│   │   ├── media/                       # ffprobe/ffmpeg (validação, metadados, thumbnail)
│   │   ├── worker.ts                    # Entrypoint do Video Worker
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   └── database/                    # data-source, migrations e seeds
│   ├── test/                            # Testes e2e
│   ├── specs/                           # Specs de teste e2e (plan-test-specs)
│   ├── compose.yaml                     # Docker Compose (API, worker, PostgreSQL, Mailpit, Redis, MinIO)
│   └── Dockerfile.dev
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── CLAUDE.md                            # Instruções para IA
├── FC Tube.fig                          # Design system do projeto (Figma)
├── whiteboard.png                       # Quadro branco do projeto
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída (backend) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 🔧 Ajustes na base herdada (antes da Fase 03)

O repositório base (`main` do projeto original, Fases 01 e 02) não passava na Definition of Done do `CLAUDE.md`. Esses ajustes foram feitos na `feature/phase-03-videos`, sem mudar comportamento (o do `test:e2e` foi achado no fechamento da fase; os demais, antes de qualquer código da Fase 03):

| Problema na base | Ajuste |
|---|---|
| `.env.example`: `MAIL_FROM="StreamTube" <noreply@streamtube.com>` quebra o parse do `docker compose` (contraria a seção "Environment File Conventions" do `nestjs-project/CLAUDE.md`) | Valor inteiro entre aspas simples, mesmo endereço |
| `migrations.integration-spec.ts` falhava em toda execução após a primeira: apagava as tabelas, mas não o enum `verification_tokens_type_enum` | O `beforeAll` passa a apagar também o enum |
| `npm run lint` com 150 erros (`no-unsafe-*`, `require-await`, `no-unused-vars`, `unbound-method`, `no-unsafe-function-type`) | Tipagem corrigida em `channels.service.ts`, `src/test/create-test-data-source.ts`, `src/test/mailpit.ts` e nos testes; helper `src/test/response-body.ts` para ler o `res.body` do supertest |
| `nestjs-project/CLAUDE.md` diz que o `npm run test:e2e` "already configured" com `--runInBand`, mas o script do `package.json` não tinha a flag (inconsistência entre CLAUDE.md e código) | `--runInBand` adicionado ao script `test:e2e` |
| `unbound-method` em `expect(mock.metodo)` nos testes — falso positivo conhecido com mocks do Jest | Regra desligada só para `*.spec.ts`, `*.integration-spec.ts` e `*.e2e-spec.ts` em `eslint.config.mjs` (a doc do typescript-eslint indica a variante do Jest para testes) |

## 🧭 Decisões técnicas da Fase 03

Registradas em [`docs/decisions/technical-decisions-phase-03-videos.md`](docs/decisions/technical-decisions-phase-03-videos.md) (opções, trade-offs e justificativa completa de cada uma). Resumo:

| TD | Tema | Decisão | Por quê |
|---|---|---|---|
| 01 | Fila de processamento (o "TBD" do projeto) | BullMQ + Redis (`@nestjs/bullmq`) | Integração documentada pelo NestJS 11; já traz tentativas, backoff exponencial e conjunto de falhas que o ciclo de status precisa; mantém a fila como container próprio, como no diagrama |
| 02 | Cliente do object storage | AWS SDK v3 + presigner | Gera as URLs pré-assinadas de upload por parte e de leitura/download; o mesmo código serve MinIO (local) e S3 (produção) |
| 03 | Buckets e chaves | Um bucket privado, chaves por vídeo (`videos/{id}/...`) | Um único ponto de controle de acesso para rascunhos; um bucket só para configurar |
| 04 | Endereço do storage nas URLs assinadas | Dois endpoints: interno (`minio:9000`) e público | A API e o worker usam o nome do serviço do Compose; o navegador precisa de um endereço alcançável, e a assinatura inclui o host |
| 05 | Upload de até 10GB | Multipart direto no storage com URLs pré-assinadas | Nenhum byte de vídeo passa pela API, que não trava; permite retomar o envio após falha |
| 06 | Pré-cadastro e início do processamento | Rascunho criado ao iniciar o upload; endpoint de conclusão enfileira o job | A conclusão do multipart já exige uma chamada à API; enfileirar ali não acrescenta passo |
| 07 | Como o worker roda | Mesma base de código NestJS, entrypoint e container próprios | Container separado como no diagrama, sem duplicar entidade e configuração de vídeos |
| 08 | FFmpeg / ffprobe | Binários do sistema via `child_process` | Caminho mantido (o `fluent-ffmpeg` foi arquivado em 2025); são só duas chamadas |
| 09 | URL única | Id público curto e aleatório, com restrição de unicidade | Atende "única" e "curta", não muda se o título mudar |
| 10 | Streaming e download | URLs pré-assinadas de leitura (range/206 pelo storage) e de download | Reprodução sem baixar o arquivo inteiro, sem bytes passando pela API |
| 11 | Ciclo de status e falha | Status de processamento separado da publicação; retentativa com backoff e, esgotada, `failed` | Processamento e publicação mudam por motivos e fases diferentes; a Fase 04 adiciona publicação sem migrar estados |
| 12 | Formatos aceitos | Lista de formatos reproduzíveis no navegador, validada no início do upload e pelo ffprobe | Sem transcodificação, só aceitar o que o navegador toca garante streaming de todo vídeo `ready` |
| 13 | Uploads abandonados | Varredura agendada pelo banco + expiração do próprio MinIO | Mantém rascunho e storage consistentes; o MinIO não tem a regra de expiração de multipart do S3 |

Os TDs 12 e 13 não estão no enunciado do desafio: foram apontados como decisões faltantes pelo `/plan-validate` e decididos no `/plan-resolve`.

### Valores padrão e desvios da implementação

O plano deixou alguns valores em aberto, e alguns pontos precisaram mudar ao implementar. Cada um está registrado com o motivo no [`progress.md`](docs/phases/phase-03-videos/progress.md) da fase. Resumo:

| Ponto | O que ficou | Por quê |
|---|---|---|
| Imagens do MinIO | `cgr.dev/chainguard/minio` e `cgr.dev/chainguard/minio-client` | As imagens oficiais `minio/minio` e `minio/mc` não estão mais disponíveis para download (Docker Hub/Quay). As da Chainguard trazem os mesmos binários; o storage continua sendo MinIO real no Compose |
| `@nestjs/bullmq` | `^11.0.5` em vez da `12.0.2` do `library-refs.md` | A 12 é só ESM e o Jest (ts-jest, CommonJS) não consegue carregá-la. A 11.0.5 tem a mesma API, aceita Nest 11 e bullmq 6 |
| `ioredis` | Dependência explícita | O bullmq 6 deixou de instalá-lo; sem ele a conexão com o Redis falha |
| Tamanho da parte do upload | 16 MiB (`VIDEO_UPLOAD_PART_SIZE_BYTES`) | O cenário e2e do próprio plano assina 2 partes de um vídeo de 50 MB; com partes maiores ele teria uma só. 10GB ficam em 640 partes (limite do S3: 10.000) |
| Validade das URLs assinadas | 3600 s (`VIDEO_PRESIGNED_URL_TTL_SECONDS`) | Valor em aberto no plano (OQ-04 do research); escolhido na implementação |
| Idade de upload abandonado | 12 h (`VIDEO_UPLOAD_MAX_AGE_HOURS`) | Precisa ser menor que a expiração do MinIO (`STORAGE_STALE_UPLOADS_EXPIRY_HOURS`, 24 h), para a varredura marcar `failed` antes de o MinIO apagar as partes; o Joi garante essa ordem |
| Intervalo da varredura | 60 min (`VIDEO_SWEEP_INTERVAL_MINUTES`) | Valor em aberto no plano; escolhido na implementação |
| Frame do thumbnail | 5 s, ou a metade de vídeos mais curtos (`VIDEO_THUMBNAIL_OFFSET_SECONDS`) | Valor em aberto no plano (a regra `min(offset, duração/2)` é do plano); escolhido na implementação |
| `FRONTEND_ORIGIN` | Chave só do Compose, padrão `http://localhost:3001` | Origem que o MinIO libera no CORS para o navegador enviar as partes (porta do frontend da Fase 02) |
| `REDIS_DB` | Testes usam o banco lógico 1 do Redis | Sem isso o `video-worker` em execução consumiria os jobs criados pelos testes |
| Build do worker | Modo watch compila em `dist-worker/` | API e worker no mesmo `dist/` apagariam a saída um do outro a cada recompilação |
| Configuração compartilhada | Opções do `ConfigModule` e do `TypeOrmModule` em arquivos próprios | API e worker carregam exatamente as mesmas configurações |
| Migrations no teste | Remoção das tabelas uma por vez em `migrations.integration-spec.ts` | Com a nova FK `videos → channels`, remover em paralelo causava deadlock no PostgreSQL |
| Segurança | URLs assinadas sem a query string nos logs e no motivo de falha do job | No teste com o worker real, o ffprobe gravava a URL com a assinatura no log e no Redis |

Pontos que o plano deixou para conferir na implementação, confirmados no MinIO real: o `ETag` já é exposto ao navegador por padrão; o `Content-Disposition` se mantém nas respostas `206`; o erro do BullMQ que não retenta é `UnrecoverableError`.

Fora do escopo desta fase (ficam como tarefas separadas): o `npm run openapi:export` roda sem o plugin do `@nestjs/swagger`, então os DTOs de requisição saem com schema vazio no `openapi.json` (o `RegisterDto` da Fase 02 já estava assim); o Jest precisa de `--forceExit` para encerrar (já acontecia antes da fase).

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars) |
| Fila | BullMQ + Redis (`@nestjs/bullmq`) |
| Object Storage | MinIO (S3), AWS SDK v3 + `s3-request-presigner` |
| Processamento de vídeo | FFmpeg / ffprobe (binários do sistema) |
| Banco de Dados | PostgreSQL 17 |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
</content>
