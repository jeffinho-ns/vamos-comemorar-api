# Colisão de IDs de reservas (place / bar / establishment)

Classificação: **correção de segurança prioritária**. Branch sugerida: `fix/reservation-id-collision`.

Este documento **não** autoriza correção nesta entrega da galeria. A vulnerabilidade é pré-existente e deve seguir em branch independente.

## Problema

`tenancy/queryScope.js` (`canReadEstablishment`) compara o ID recebido com `req.tenant.establishmentIds` por igualdade numérica.

`tenancy/tenantScope.js` documenta que `establishmentIds` do tenant são **operacionais** (place/bar), não o ID canônico de `establishments`.

Os espaços numéricos de `places.id`, `bars.id` e `establishments.id` **não** são o mesmo identificador. Um place `10` pode coexistir com um bar `10` de outra casa. Tratar o número como se fosse o mesmo recurso mistura tenants.

## Arquivos afetados

- `tenancy/queryScope.js` — `canReadEstablishment`, `denyIfCannotReadEstablishment`, `establishmentScopeClause`
- `tenancy/tenantScope.js` — monta `establishmentIds` operacionais; `operationalEstablishmentIdFromRow` prefere `legacy_place_id`
- `tenancy/tenantMiddleware.js` — publica `req.tenant.establishmentIds`
- `routes/reservas.js` — autoriza detalhe/atualização com `canReadEstablishment(req, place_id)`
- `routes/restaurantReservations.js`
- `routes/birthdayReservations.js` — usa `id_casa_evento`
- `routes/largeReservations.js`
- `routes/walkIns.js`
- `routes/waitlist.js`
- `routes/guestListsAdmin.js`
- `routes/restaurantReservationBlocks.js`
- `routes/restaurantReservationSettings.js`
- `routes/restaurantAreas.js`
- `routes/restaurantTables.js`
- `controllers/EventosController.js`

A galeria **não** usa `canReadEstablishment`. O catálogo resolve casa canônica em `services/establishmentMediaCatalog.js` (`scopeIncludesHouse`) e exige alias operacional coerente.

## Evidência já identificada

1. `canReadEstablishment` só verifica `ids.includes(id)`:

```49:56:tenancy/queryScope.js
function canReadEstablishment(req, establishmentId) {
  const tenant = req && req.tenant;
  if (!tenant || tenant.isAdmin) return true;
  const id = Number(establishmentId);
  if (!Number.isFinite(id) || id <= 0) return true;
  const ids = Array.isArray(tenant.establishmentIds) ? tenant.establishmentIds.map(Number) : [];
  return ids.includes(id);
}
```

2. Comentário oficial do escopo: IDs são operacionais (place/bar), compatíveis com `restaurant_reservations.establishment_id`.
3. `routes/reservas.js` passa `reserva.place_id` / `e.id_place` para essa checagem. Se o escopo do ator contiver o mesmo número vindo de um **bar** de outra casa, a igualdade numérica autoriza.
4. Testes da galeria já simulam colisão place/bar (`place 10` vs `bar 10`) no isolamento de mídia. Isso **não** prova o mesmo isolamento nas rotas de reserva.

Não foi feita nova auditoria de reservas nesta tarefa.

## Impacto

- Leitura ou mutação de reserva, walk-in, waitlist ou lista de convidados de outra casa quando o ID operacional colide.
- Falso positivo de autorização sem cruzar organização + tipo de ID (place vs bar vs canônico).
- Risco alto em operação real (Highline e demais casas).

## Relação com a galeria

A colisão **não bloqueia** o isolamento da galeria: `/api/media/*` autoriza pelo ID canônico e pelos aliases da **mesma** casa, com filtro de organização.

Os testes de mídia que exercitam `/api/events`, convidados e check-in usam outro guarda (`establishmentMediaLegacyGuard`), não `queryScope.canReadEstablishment`. A colisão de reservas permanece um risco **fora** do catálogo, a corrigir na branch própria.

## Estratégia proposta (branch independente)

1. Introduzir resolvedor único: tipo explícito (`place` | `bar` | `canonical`) + `organization_id`.
2. `canReadEstablishment` deixa de aceitar igualdade nua; passa a receber o tipo do ID da rota.
3. Rotas de reserva de restaurante continuam em ID operacional, mas só depois de mapear para a casa canônica da org ativa.
4. Rotas de evento/reserva de place usam `legacy_place_id`, nunca `legacy_bar_id` com o mesmo número.
5. Recusar quando o mapeamento for ambíguo.
6. Não reutilizar IDs de Sítio Ilha (10/15/18) como atalho.

## Testes necessários

- Duas organizações, três casas, IDs cruzados (place da org A = bar da org B).
- Colaborador da casa A não lê reserva cujo `place_id` coincide com o `bar_id` de B.
- Dono da reserva continua lendo a própria.
- Super admin / org ativa.
- Listagens com `establishmentScopeClause` não vazam pelo número colidente.
- Não misturar esses testes com a suíte da galeria além de um caso de regressão pontual.

## O que não fazer nesta branch da galeria

- Não alterar `queryScope.js` nem rotas de reserva neste trabalho.
- Não “aproveitar” a allowlist da galeria como correção de reservas.
