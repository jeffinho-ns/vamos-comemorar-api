# Handoff — Campanha Meta + aniversário Justino + saída do Wame

Atualizado: **1 dez 2026** (noite). Sem senhas/tokens. **Retomar amanhã (2 dez) noutro PC, com o celular do Justino na mão.**

## Repos e commits (já no GitHub)

| Repo | Branch | Commit relevante |
|---|---|---|
| `vamos-comemorar-api` | `master` | ver `git log` (handoff + roteamento Meta por casa) |
| `vamos-comemorar-next` | `main` | `f75bd884` |
| `agilizaiapp-bi-justino` | `main` | `7d376d0` (ZigClientes — Apps Script ainda precisa publicar no Google) |

No outro PC:

```bash
git pull
```

nos três repos. Migration de aniversário **já rodou** em produção (`birth_month`/`birth_day`, `birthday_campaign_runs`).

---

## AMANHÃ (2 dez) — virada Justino Wame → app Meta (espelho)

Objetivo: tirar **só o Seu Justino** (`11 5200-3650`, `establishment_id = 1`) da Wame e ligar no app **Agilizaiapp Atendimento**, **sem tirar o WhatsApp Business do celular**.

### O que já está feito (1 dez)

- App Meta **publicado**. Análise de 26 nov 2026 **aprovada**: `whatsapp_business_messaging`, `whatsapp_business_management`, `public_profile`.
- Template `agilizai_campanha_marketing` **aprovado**.
- Webhook do app: `https://api.agilizaiapp.com.br/api/webhooks/whatsapp` (não usar `/api/webhooks/wame` aqui).
- Verify token preenchido. Health produção: `webhookReady: true`; ainda `wameOutbound: true` (global).
- Campos do webhook **Assinados**: `messages`, `history`, `smb_message_echoes`, `message_template_status_update`.
- Código: linha Meta da casa vence o provider global Wame (`shouldSendViaWame` em `whatsappService.js` + painel admin). **Não** mudar `WHATSAPP_OUTBOUND_PROVIDER=meta` no Render enquanto Pracinha/Highline/Rooftop estão na Wame.
- SOL de fotos/anti-loop já no `master` (`dd73ba69`).
- Celular da casa **não** esteve disponível hoje — Embedded Signup ficou para amanhã.

### O que NÃO é QR code

A Wame (QR / aparelhos conectados / código 8 dígitos) **não** é o fluxo do app Meta.  
Amanhã: **Embedded Signup + coexistência**. O número **já está** no WhatsApp Business no telefone. A Meta manda mensagem da conta **Facebook Business** → no celular: Connect → colar o código do computador.

**Proibido:** “Adicionar número” API puro (tira o app do celular). Desinstalar/sair do WhatsApp Business no telefone. QR da Wame de novo.

### Passo a passo amanhã (celular na mão)

1. `git pull` neste repo. Confirmar deploy do commit de roteamento no Render.
2. Developers: app **Agilizaiapp Atendimento** → Casos de uso → WhatsApp → **Configuração**. Conferir webhook + os 4 campos assinados.
3. **Conectar no WhatsApp** (Embedded Signup). Login Meta do Justino / Jefferson (portfólio Agilizaiapp, **não** Ideiaum).
4. Escolher o número **já usado no Business App**: `11 5200-3650`. Marcar conectar WhatsApp Business existente / coexistência.
5. No celular: mensagem Facebook Business → Connect → código.
6. Autorizar histórico se pedir.
7. **Só depois do número aparecer na WABA deste app:** desconectar **somente** a instância Justino na Wame (`dash.wame.api.br`). Deixar Pracinha/Highline/Rooftop.
8. Admin Agilizai casa 1 → cadastrar `whatsapp_phone_lines`: `phone_number_id` + token + `551152003650`.
9. Teste: “oi” de um celular pessoal → SOL responde no WhatsApp **e** no inbox. Atendente manda pelo celular → deve espelhar (`smb_message_echoes`).
10. Só então 1 template de teste no seu número; depois piloto 20–50 aniversariantes.

Janela típica sem SOL no Justino: 10–20 min entre desligar Wame e completar o Signup. Fazer em horário calmo.

### Campanha dezembro (depois do teste de “oi”)

- Sync reservas já rodou (~86 tags `aniversario-12`). Prepare **exige** `marketing_opt_in` (sync **não** liga opt-in).
- Painel aniversário ainda **não** manda `image_url` (header IMAGE do template). Arte HTTPS precisa ir na campanha.
- `{{1}}`/`{{2}}` sem Enter. Auto mensal `BIRTHDAY_MONTHLY_AUTO` continua off.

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
- App **Agilizaiapp Atendimento** **publicado** (id `1595622948549717`).
- Permissões aprovadas em 26 nov 2026: `whatsapp_business_messaging`, `whatsapp_business_management`, `public_profile`.
- Template `agilizai_campanha_marketing` (pt_BR, Marketing, header IMAGE, body `{{1}}`/`{{2}}`) **aprovado**.
- Webhook do app apontando para produção; campos `messages` + espelho/campanha assinados (ver bloco AMANHÃ).
- Número do Justino **ainda no Wame** até o Embedded Signup de 2 dez.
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

### A) Virada Justino (2 dez — ver bloco AMANHÃ no topo)
Embedded Signup espelho → cadastrar `whatsapp_phone_lines` → teste “oi” → só então desconectar Wame do Justino.  
**Não** mudar `WHATSAPP_OUTBOUND_PROVIDER` global (outras casas continuam Wame).

### B) Campanha aniversariantes dezembro
1. Arte HTTPS no header do template.
2. Prévia opt-in; backfill consciente se o lote vier zerado.
3. 1 envio teste → piloto 20–50 → resto do mês.
4. Cliente que responde cai na SOL (`processInboundTurn`).

### C) Depois do Justino estável
Repetir casa a casa (Pracinha, Highline, Rooftop). Só no fim `WHATSAPP_OUTBOUND_PROVIDER=meta`.

### C) Zig (opcional, depois)
1. Publicar no Google Apps Script: arquivo `ZigClientes.gs` + trecho no `Code.gs`.
2. Robô/export alimentar a aba.
3. Botão **Sync Zig** passa a funcionar.

---

## O que NÃO fazer agora

- Não desconectar Wame das **outras** casas; Justino só **depois** do Signup confirmar na WABA Agilizai.
- Não conectar o app Meta por QR (Wame/Web). Só Embedded Signup + código no Business App.
- Não mudar `WHATSAPP_OUTBOUND_PROVIDER` global enquanto houver casa na Wame.
- Não disparar milhares sem opt-in / sem template aprovado / sem phone_line da casa.
- Não reutilizar número/portfólio banidos (Ideiaum / `91109-1838`).

---

## Arquivos-chave

- API: `services/whatsappService.js` (`shouldSendViaWame`), `routes/whatsappAdmin.js`, `services/birthday/*`, `services/campaigns/campaignLineContext.js`
- Front: `app/admin/whatsapp/campanhas/AniversarioPanel.tsx`
- BI: `apps-script/ZigClientes.gs`
- Env relevantes: `WHATSAPP_OUTBOUND_PROVIDER`, `WHATSAPP_CAMPAIGN_TEMPLATE_NAME`, `BIRTHDAY_MONTHLY_AUTO` (ficar `false`)
