# Galeria de mídias multi-tenant — operação de backend

Documento operacional da API. Sem segredos. Placeholders só para credenciais e valores de ambiente.

A galeria nova fica atrás de flags. O fluxo legado autorizado continua quando a casa não está habilitada.

## Flags da API

| Variável | Efeito |
| --- | --- |
| `ESTABLISHMENT_MEDIA_ENABLED` | Só o valor `true` monta `/api/media/*`. Qualquer outro valor: endpoints 404. Legado segue. |
| `ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS` | Lista de IDs **canônicos** de `establishments.id`, separados por vírgula. |

Regras de ativação gradual:

1. Flag global desligada: funcionalidade desativada.
2. Flag ligada e allowlist vazia ou ausente: **nenhum** estabelecimento habilitado.
3. Allowlist inválida (texto, ID `<= 0`, token vazio, lixo): falha fechada, ninguém habilitado.
4. Flag ligada e allowlist preenchida: somente os IDs canônicos listados.
5. Não use IDs de `places` nem de `bars` na allowlist. Não assuma que Sítio Ilha é 10, 15 ou 18. Consulte `establishments.id`.
6. Allowlist **não** substitui autenticação nem autorização.
7. Casa fora da allowlist continua no fluxo legado autorizado.

Exemplo de piloto (valores ilustrativos, confirme o ID canônico no banco):

```bash
export ESTABLISHMENT_MEDIA_ENABLED=true
export ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS='<id-canonico-1>,<id-canonico-2>'
```

Rollback imediato da feature:

```bash
export ESTABLISHMENT_MEDIA_ENABLED=false
unset ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS
```

Não dropar `media_assets` no rollback da primeira versão.

## Autorização

- Todas as rotas `/api/media/*` exigem `Authorization: Bearer`.
- Organização ativa: header `x-organization-id` quando o usuário tem mais de uma org.
- `:establishmentId` é o ID canônico. Alias de bar/place só entra pelas rotas de mapeamento explícito.
- Leitura: `cardapio:read` / `eventos:read` (ou UEP equivalente).
- Escrita: `cardapio:update` / `eventos:update`.
- Super admin também respeita a allowlist.

Rotas:

- `GET /api/media/establishments?module=cardapio|eventos`
- `GET /api/media/cardapio-bars/:barId/establishment`
- `GET /api/media/event-places/:placeId/establishment`
- `GET /api/media/establishments/:id/assets`
- `POST /api/media/establishments/:id/assets` multipart campo `image`, máx. 5 MB, jpeg/png/webp

Upload grava `media/establishments/<id>/<uuid>.webp` e registra `storage_path` no catálogo. Falha após o storage **não** apaga o objeto: o insert pode ter commitado. Reconciliar órfãos depois, sem delete automático.

Rotas legadas (`/api/images/*`, `/api/cardapio/gallery/*`) continuam autenticadas e isoladas por casa, independentemente da flag.

## Migration

Arquivo: `migrations/2026-12-29_establishment_media_assets.sql`

- Expand-only, idempotente (`IF NOT EXISTS`).
- Cria `media_assets` com FK para `establishments` (`ON DELETE RESTRICT`) e `users` (`ON DELETE SET NULL`).
- Unique `(establishment_id, storage_path)`.
- Índices parciais para assets ativos.
- `ALTER` aditivo em `cardapio_images.organization_id`, `cardapio_images.bar_id` e `places.organization_id`.
- Coluna nula `media_assets.recovery_run_id` e tabelas `media_recovery_runs`, `media_recovery_run_assets` e `media_orphan_uploads`.
- Não move nem apaga imagens.
- `lock_timeout` 5s e `statement_timeout` 60s.

Não execute em produção sem autorização, backup e janela. Esta missão local **não** aplica migration em produção.

Ensaio local (Postgres descartável, nunca `DATABASE_URL` de produção):

```bash
# Exemplo com o container local de teste já usado pela suíte da galeria.
# Troque host/porta/banco pelos do Postgres descartável da sua máquina.
psql "postgresql://<usuario-local>:<senha-local>@127.0.0.1:55432/<banco-descartavel>" \
  -v ON_ERROR_STOP=1 \
  -f migrations/2026-12-29_establishment_media_assets.sql

# Segunda execução: deve concluir sem erro.
psql "postgresql://<usuario-local>:<senha-local>@127.0.0.1:55432/<banco-descartavel>" \
  -v ON_ERROR_STOP=1 \
  -f migrations/2026-12-29_establishment_media_assets.sql
```

## Identidade de auditoria PostgreSQL

Arquivo: `scripts/saas/audit_establishment_media_identity.sql`

Crie um papel só de leitura, com `SELECT` nas tabelas listadas. Não use o usuário da aplicação nem superusuário como substituto de auditoria.

```bash
# Depois de criar o papel fora deste documento:
psql "postgresql://<admin-local>@127.0.0.1:<porta>/<banco>" \
  -v ON_ERROR_STOP=1 \
  -f scripts/saas/audit_establishment_media_identity.sql
```

Variáveis da auditoria (não use `DATABASE_URL`):

```bash
export MEDIA_AUDIT_DATABASE_URL='postgresql://media_auditor:<senha>@<host-autorizado>:5432/<banco>'
export MEDIA_AUDIT_DATABASE_NAME='<nome-exato-do-banco>'
```

## Auditoria PostgreSQL (somente leitura)

Funciona **antes e depois** de `media_assets`. Inclui casas sem imagens.

```bash
node scripts/saas/audit_establishment_media.js
psql "$MEDIA_AUDIT_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/saas/audit_establishment_media_legacy.sql
psql "$MEDIA_AUDIT_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/saas/audit_establishment_media_extended.sql
```

Fontes cobertas: `establishments`, `bars`, `places`, `photos`, `menu_items`, `cardapio_images`, `eventos` (imagem e combo), `executive_events`, logos, capas, carrosséis, parceiros, anúncios/banners, popups.

## Inventário Firebase (somente leitura)

Identidade exigida: **Storage Object Viewer**, restrita ao bucket. Não use a service account administrativa da API como substituto.

```bash
export MEDIA_INVENTORY_PROJECT_ID='<project-id>'
export MEDIA_INVENTORY_CLIENT_EMAIL='<auditor-storage-object-viewer@...>'
export MEDIA_INVENTORY_PRIVATE_KEY='<chave-privada-com-\n>'
export MEDIA_INVENTORY_BUCKET='<bucket>'
export MEDIA_INVENTORY_BUCKET_NAME='<bucket>'
node scripts/saas/inventory_establishment_media.js
```

Sem credencial, use storage simulado:

```bash
export MEDIA_INVENTORY_MODE=mock
export MEDIA_INVENTORY_BUCKET=mock-bucket
export MEDIA_MOCK_INVENTORY_FILE=/tmp/media-inventory-mock.json
node scripts/saas/inventory_establishment_media.js
```

O inventário lista com paginação, registra caminhos completos e **não** baixa, move, apaga, altera metadata nem gera token público.

## Auditoria integrada

Cruza PostgreSQL e inventário. Relatório por organização e estabelecimento: ID canônico, nomes, referências, existentes, recuperáveis, já cadastradas, duplicidades, arquivos inexistentes, externas, sem proprietário, conflitos entre orgs, ambíguas, variantes, excluídos logicamente. Inclui casas sem imagens.

```bash
export MEDIA_AUDIT_DATABASE_URL='postgresql://media_auditor:<senha>@<host>:5432/<banco>'
export MEDIA_AUDIT_DATABASE_NAME='<banco>'
export MEDIA_INVENTORY_MODE=mock   # ou credenciais Object Viewer
export MEDIA_LEGACY_PROXY_ORIGIN='https://<origem-do-proxy>'
node scripts/saas/audit_establishment_media_integrated.js
```

Normalização aceita path de storage, URL Firebase do bucket esperado, `gs://` do mesmo bucket e URL do proxy `/public/images/`. FTP, Cloudinary, basename e URL externa vão para revisão. Associação só pelo nome do arquivo é recusada. URLs externas não são buscadas.

## Recovery

Fases obrigatórias:

1. Auditoria read-only
2. Plano / dry-run (padrão)
3. Dry-run conferido
4. Aplicação autorizada
5. Validação
6. Rollback lógico da execução, se preciso

Travas que **permanecem**:

- `MEDIA_RECOVERY_ENV=staging`
- `MEDIA_STAGING_DATABASE_URL` / `MEDIA_STAGING_DATABASE_NAME` / `MEDIA_STAGING_BUCKET`
- `--apply` exige `MEDIA_RECOVERY_CONFIRM=apply-staging-only`
- `--rollback` exige `MEDIA_RECOVERY_ROLLBACK_CONFIRM=rollback-staging-only`
- Produção exige autorização explícita, identificação do banco e do bucket, e plano aprovado. Este fluxo recusa `MEDIA_RECOVERY_ENV` diferente de `staging`.

O recovery:

- é idempotente (`ON CONFLICT DO NOTHING`)
- respeita organização e casa
- não modifica referências legadas
- não move nem apaga arquivos
- não reativa registro com `deleted_at`
- registra conflitos em `pending`

Dry-run local com storage simulado:

```bash
export MEDIA_RECOVERY_ENV=staging
export MEDIA_STAGING_DATABASE_URL='postgresql://<usuario-local>@127.0.0.1:<porta>/<banco-descartavel>'
export MEDIA_STAGING_DATABASE_NAME='<banco-descartavel>'
export MEDIA_STAGING_BUCKET='mock-bucket'
export MEDIA_INVENTORY_MODE=mock
export MEDIA_MOCK_INVENTORY_FILE=/tmp/media-inventory-mock.json
node scripts/saas/recover_establishment_media.js
# repetir o mesmo comando: o plano deve permanecer estável
```

Aplicação somente em staging autorizado:

```bash
export MEDIA_RECOVERY_CONFIRM=apply-staging-only
export MEDIA_RECOVERY_RUN_ID='media-recovery-<uuid-unico>'
# JSON local é opcional. O ledger oficial fica em media_recovery_runs.
node scripts/saas/recover_establishment_media.js --apply
```

Rollback lógico da execução (não apaga arquivo no bucket; lê o ledger no banco):

```bash
export MEDIA_RECOVERY_ROLLBACK_CONFIRM=rollback-staging-only
export MEDIA_RECOVERY_RUN_ID='media-recovery-<uuid-unico>'
node scripts/saas/recover_establishment_media.js --rollback
```

## Recovery em produção (procedimento separado)

O script de staging **continua** recusando `MEDIA_RECOVERY_ENV` diferente de `staging`. Produção usa outro arquivo e **não** deve ser executado nesta etapa local.

Fases: auditoria read-only, geração de plano, dry-run, aprovação explícita do plano, apply, validação, rollback.

```bash
# NÃO executar agora. Placeholders apenas.
export MEDIA_RECOVERY_ENV=production
export MEDIA_PRODUCTION_DATABASE_URL='postgresql://<usuario-autorizado>@<host>:5432/<banco>'
export MEDIA_PRODUCTION_DATABASE_NAME='<banco>'
export MEDIA_PRODUCTION_BUCKET='<bucket>'
export MEDIA_INVENTORY_PROJECT_ID='<project-id>'
export MEDIA_INVENTORY_CLIENT_EMAIL='<auditor-storage-object-viewer@...>'
export MEDIA_INVENTORY_PRIVATE_KEY='<chave>'
export MEDIA_INVENTORY_BUCKET='<bucket>'
export MEDIA_INVENTORY_BUCKET_NAME='<bucket>'
node scripts/saas/recover_establishment_media_production.js
```

Apply de produção exige, no mesmo comando: ambiente explícito, banco esperado, bucket esperado, `MEDIA_RECOVERY_RUN_ID` único, plano previamente aprovado (`MEDIA_RECOVERY_PLAN_FILE` + hash), `MEDIA_RECOVERY_CONFIRM=apply-production-approved`, revalidação de ownership/conflitos, transação com registro da execução e relatório final. Inventário mock é recusado. Não move, renomeia nem apaga arquivos. Não altera referências antigas de cardápio ou eventos.

Órfãos de upload (Firebase ok, insert incerto): `node scripts/saas/reconcile_establishment_media_orphans.js` apenas lista. Não há delete automático.

## Testes locais

```bash
npm test
node --test --test-concurrency=1 tests/unit/commercialFoundation.test.js tests/unit/commercialPilotAllowlist.test.js
```

A suíte da galeria usa Postgres descartável em `127.0.0.1:55432` (`media_gallery_test`). Sem esse banco, o teste de integração faz skip, salvo `MEDIA_REQUIRE_PG=true`.

## Comandos de produção (somente após autorização)

Não execute estes comandos nesta etapa local. Placeholders substituem credenciais.

Migration:

```bash
# 1) backup/restore ensaiado
# 2) conferir schema e janela
psql "$PRODUCTION_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f migrations/2026-12-29_establishment_media_assets.sql
# reaplicar o mesmo comando para comprovar idempotência
```

Dry-run de recuperação **não** usa produção: a trava atual exige `MEDIA_RECOVERY_ENV=staging`.

```bash
export MEDIA_RECOVERY_ENV=staging
export MEDIA_STAGING_DATABASE_URL='postgresql://<usuario-staging>@<host-staging>:5432/<banco-staging>'
export MEDIA_STAGING_DATABASE_NAME='<banco-staging>'
export MEDIA_STAGING_BUCKET='<bucket-staging>'
export MEDIA_INVENTORY_MODE=mock
node scripts/saas/recover_establishment_media.js
```

Aplicação de recovery em produção continua bloqueada pelo código até autorização explícita, identificação do banco/bucket e plano aprovado. Não remova `MEDIA_RECOVERY_ENV=staging`.

Ativação piloto (depois de migration, auditoria e aceite):

```bash
# API
ESTABLISHMENT_MEDIA_ENABLED=true
ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS='<id-canonico-confirmado>'

# Front
NEXT_PUBLIC_ESTABLISHMENT_MEDIA_ENABLED=true
NEXT_PUBLIC_ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS='<id-canonico-confirmado>'
```

Confirme o ID em `establishments.id`. Não use 10, 15 ou 18 sem essa consulta.

Expansão: acrescente IDs canônicos nas duas allowlists. Rollback: desligue as duas flags; não dropar `media_assets`.

Validação posterior: colaborador da casa piloto faz upload/crop/reuso; outra organização recebe 404; casa fora da allowlist permanece no legado; `/api/media/*` some ao desligar a flag da API.

## O que esta operação não faz

- Não aplica migration, backfill ou flags em produção.
- Não altera regras do Firebase.
- Não exclui nem move imagens.
- Não corrige a colisão pré-existente de IDs de reservas (`docs/RESERVATION-ID-COLLISION.md`).
