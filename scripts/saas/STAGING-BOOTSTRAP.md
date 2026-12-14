# Homologação SaaS — bootstrap isolado

Este procedimento é exclusivo do banco Render `agilizai_saas_staging`.
Não usar a URL do banco `agilizaidb` nem executar no serviço API de produção.

## Estado esperado

- Database: `agilizai_saas_staging`
- Schema de aplicação: `meu_backup_db`
- Usuário: `agilizai_saas_staging_user`
- Fixtures: duas casas fictícias, uma reserva, itens fictícios, um usuário QA.
- Nenhum dado real de clientes, convidados, usuários ou reservas é copiado.

## 1. Preparação

1. No Render, abra o banco `agilizai-saas-staging` e obtenha a External Database URL.
2. Em Networking, permita temporariamente o IP público da máquina que executará o comando (/32). Não use `0.0.0.0/0`.
3. No computador de homologação, clone/atualize a branch `saas-fase-3` do repositório da API.
4. Configure a URL apenas na sessão local do terminal, sem colar em chat, issue ou log:

```bash
export DATABASE_URL='(External Database URL do agilizai-saas-staging)'
```

Confirme o destino sem imprimir a URL:

```bash
node -e "const u=new URL(process.env.DATABASE_URL); console.log({host:u.hostname,database:u.pathname.slice(1)})"
```

O database impresso deve ser exatamente `agilizai_saas_staging`.

## 2. Criar schema legado sintético

Execute o bootstrap. O próprio SQL contém uma trava que aborta se o database não for exatamente `agilizai_saas_staging`.

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/saas/bootstrap-staging-fixture.sql
```

Verifique:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, to_regclass('meu_backup_db.users'), to_regclass('meu_backup_db.places'), to_regclass('meu_backup_db.bars'), to_regclass('meu_backup_db.restaurant_reservations')"
```

## 3. Dry-run obrigatório

O runner é configurado para dry-run por padrão:

```bash
node scripts/saas/run-saas-migrations.js
```

Revise a lista de migrations pendentes e confirme que a configuração do processo aponta para o banco de staging. O runner usa `config/database.js`, que define `search_path=meu_backup_db,public`.

## 4. Aplicação — somente após revisão

Não execute o comando abaixo até a revisão SQL integral e aprovação explícita do plano de homologação:

```bash
SAAS_MIGRATE_CONFIRM=apply node scripts/saas/run-saas-migrations.js
```

As migrations são aplicadas em ordem alfabética e cada arquivo é executado em transação. Se uma falhar, a migration corrente sofre rollback; as anteriores permanecem registradas na tabela de controle.

## 5. Pós-migration

- Executar `scripts/saas/validate_rls_staging.sql` e os smoke tests SaaS.
- Verificar isolamento entre organizações e ausência de órfãos.
- Validar a jornada comercial com provedor de pagamento em sandbox, sem cobranças reais.
- Não conectar o serviço de API de produção a este banco nem alterar variáveis do serviço de produção.

## Limpeza

Após a homologação, descartar o banco staging inteiro pelo Render se não for mais necessário. Não reaproveitar este banco como produção.
