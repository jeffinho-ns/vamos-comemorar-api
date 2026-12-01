# Handoff — Campanha Meta + aniversário Justino + saída do Wame

Atualizado: **1 dez 2026**. Sem senhas/tokens. Para retomar noutro PC.

## Repos e commits (já no GitHub)

| Repo | Branch | Commit relevante |
|---|---|---|
| `vamos-comemorar-api` | `master` | `f612c881` (+ handoff deste doc) |
| `vamos-comemorar-next` | `main` | `f75bd884` |
| `agilizaiapp-bi-justino` | `main` | `7d376d0` (ZigClientes — Apps Script ainda precisa publicar no Google) |

No outro PC:

```bash
git pull
```

nos três repos. Migration de aniversário **já rodou** em produção (`birth_month`/`birth_day`, `birthday_campaign_runs`).

---

## Decisões de produto

1. Escopo inicial: **só Seu Justino** (`establishment_id = 1`).
2. Disparo marketing: **template Meta** (fora da janela 24h). Sem texto livre em massa.
3. **Wame permanece** no atendimento até virada combinada. Não desconectar número do celular agora.
4. Sync Zig (`getZigClientes`) fica pronto no código, mas **Apps Script ainda não publicado** no Google (sem acesso). Use **Sync reservas** no painel.
5. Opt-in **não** é forçado no sync. Campanha Meta só deve ir para quem tem `marketing_opt_in = TRUE` (ou backfill consciente).

---

## O que já está pronto

### API
- Rotas `/api/admin/whatsapp/birthday/*`:
  - `POST /sync-zig` — Apps Script (ainda falha até publicar `ZigClientes`)
  - `POST /sync-reservas` — aniversariantes do **mês** via `restaurant_reservations`
  - `GET /audience-preview`
  - `POST /prepare-campaign` (cria campanha + batch, **não envia**)
  - `POST /monthly-prepare` (esqueleto; `BIRTHDAY_MONTHLY_AUTO` off)
- Batch/campanha usam `withCampaignLine` → `whatsapp_phone_lines` da casa (não token global).
- Delay padrão de lote: 800ms+.

### Front
- Admin WhatsApp → aba **Campanhas** → bloco **Aniversariantes — Seu Justino**
  - Sync Zig | Sync reservas (mês) | Prévia | Preparar lote
  - `{{1}}` = título, `{{2}}` = texto (no Agilizai)

### Dados (prod, dez/2026)
- Reservas Justino com nascimento+fone: ~1500; mês atual ~70–86.
- Sync reservas dezembro já rodou: **86** contatos no CRM (tags `reserva`, `aniversario`, `aniversario-12`).
- `whatsapp_contacts` antes tinha **0** `birth_date`; agora os do sync têm.

### Meta (estado)
- App **AgilizaiApp Atendimento** **publicado**.
- Permissões aprovadas: `whatsapp_business_messaging`, `whatsapp_business_management`, `public_profile`.
- Template `agilizai_campanha_marketing` (pt_BR, Marketing, header imagem, body com `{{1}}`/`{{2}}`) enviado para **análise**.
- Conta de modelos vista: **Test Messaging Account** (WABA teste do app). Número do Justino ainda no **Wame** — não está nessa WABA do Agilizai.
- **Não** reutilizar `11 91109-1838` (banido).

---

## Copy desejada (aniversário)

Texto humano desejado (prosa):

> Oii, Tudo bem? Aqui é do Justino  
> Seu aniversário está chegando… (pagode, chopp, CTA “responde essa mensagem”…)

**Atenção Meta:** parâmetros `{{1}}`/`{{2}}` **não podem ter quebra de linha**.  
O template genérico em análise (`Temos uma novidade pra você: {{1}}. {{2}}…`) **não carrega** essa copy longa formatada.  
Opções depois da aprovação:
1. Piloto com template genérico + textos curtos sem Enter em `{{1}}`/`{{2}}`, **ou**
2. Criar **segundo template** com o corpo quase fixo dessa copy e poucas variáveis.

### Resposta do cliente → SOL
Inbound → `processInboundTurn` / agente → `reservationFunnel` + `salesFunnelPull`.  
SOL segue funil até fechar reserva. Promoções só se estiverem na Base de Conhecimento/FAQ do Justino.

---

## Próximos passos (ordem)

### A) Quando o template atual for **Aprovado**
1. Confirmar status no WhatsApp Manager.
2. Decidir: usar genérico no piloto **ou** criar template com a copy longa.
3. Cadastrar **linha WhatsApp do Justino** no admin (`whatsapp_phone_lines`: `phone_number_id` + token).  
   - Só funciona de verdade quando o número estiver na WABA do app Agilizai (hoje ainda é Wame).
4. Prévia com opt-in; preparar lote; processar batch com **20–50** contatos piloto.
5. Validar: entrega Meta + resposta do cliente + SOL no funil.

### B) Virada Wame → Meta (produção — janela combinada)
1. Embedded Signup / espelho do número Justino no app Agilizai (**não** “Adicionar número” API puro que tira o celular).
2. Webhook Meta: `https://api.agilizaiapp.com.br/api/webhooks/whatsapp`  
   (`WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`).
3. Render: `WHATSAPP_OUTBOUND_PROVIDER=meta` (hoje tipicamente `wame`).
4. Testar inbound/outbound Sol no número da casa.
5. Só então desligar/cancelar Wame daquela conta.
6. Repetir casa a casa (Pracinha/Highline etc. depois do Justino estável).

### C) Zig (opcional, depois)
1. Publicar no Google Apps Script: arquivo `ZigClientes.gs` + trecho no `Code.gs`.
2. Robô/export alimentar a aba.
3. Botão **Sync Zig** passa a funcionar.

---

## O que NÃO fazer agora

- Não desconectar Wame das casas em produção sem plano de virada.
- Não mudar `WHATSAPP_OUTBOUND_PROVIDER` antes do número estar na Cloud API do app.
- Não disparar milhares sem opt-in / sem template aprovado / sem phone_line da casa.
- Não reutilizar número/portfólio banidos (Ideiaum / `91109-1838`).

---

## Arquivos-chave

- API: `services/birthday/*`, `services/campaigns/campaignLineContext.js`, `routes/birthdayCampaignsAdmin.js`, `workers/birthdayMonthlyWorker.js`
- Front: `app/admin/whatsapp/campanhas/AniversarioPanel.tsx`
- BI: `apps-script/ZigClientes.gs`
- Env relevantes: `WHATSAPP_OUTBOUND_PROVIDER`, `WHATSAPP_CAMPAIGN_TEMPLATE_NAME`, `BIRTHDAY_MONTHLY_AUTO` (ficar `false`)
