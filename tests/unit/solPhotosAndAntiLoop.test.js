'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  selectAssets,
  looksLikeHousePhotoAsk,
} = require('../../services/flyer/flyerAssetCatalog');
const { tryHousePhotoReply } = require('../../services/agent/housePhotoFastPath');
const {
  sameFunnelQuestion,
  breakRepeatedFunnelQuestion,
} = require('../../services/agent/funnelAntiLoop');
const { parseReservationFieldsFromUserText } = require('../../services/agent/reservationFunnel');
const { detectFaqTopicsFromUserText } = require('../../services/agent/faqTopicCanonical');
const { sendImage: sendWameImage } = require('../../services/wame/wameService');
const { runWithWame } = require('../../services/wame/wameContext');
const { sendImage: sendWhatsappImage } = require('../../services/whatsappService');

const JUSTINO_ASSETS = [
  { id: 1, asset_kind: 'casa', title: 'lounge-1', usage_hint: 'Área lounge de 10 lugares', media_url: 'https://cdn/l1.jpg', is_active: true },
  { id: 2, asset_kind: 'casa', title: 'lounge-2', usage_hint: 'Área lounge de 10 lugares', media_url: 'https://cdn/l2.jpg', is_active: true },
  { id: 3, asset_kind: 'casa', title: 'lounge-spatem-2', usage_hint: 'Área lounge spatem de 10 lugares', media_url: 'https://cdn/ls.jpg', is_active: true },
  { id: 7, asset_kind: 'casa', title: 'quintal-1', usage_hint: 'Área quintal', media_url: 'https://cdn/q1.jpg', is_active: true },
  { id: 10, asset_kind: 'casa', title: 'salao-bistro', usage_hint: 'Área club com bistrô', media_url: 'https://cdn/sb.jpg', is_active: true },
];

describe('SOL: fotos da casa/lounge + Wame + anti-loop', () => {
  it('selectAssets seleciona fotos do lounge quando cliente pede imagem da casa do lounge', () => {
    const picked = selectAssets({
      assets: JUSTINO_ASSETS,
      kind: 'casa',
      query: 'Você tem imagem da casa do lounge?',
      limit: 3,
    });
    assert.equal(picked.length, 3);
    assert.ok(picked.every((a) => a.title.startsWith('lounge')));
  });

  it('selectAssets casa sinônimos (spaten -> spatem, externa -> quintal) e faz fallback em pedido genérico da casa', () => {
    const spaten = selectAssets({
      assets: JUSTINO_ASSETS,
      kind: 'casa',
      query: 'tem foto do lounge spaten?',
      limit: 3,
    });
    assert.equal(spaten[0].id, 3);

    const externa = selectAssets({
      assets: JUSTINO_ASSETS,
      kind: 'casa',
      query: 'tem foto da área externa?',
      limit: 3,
    });
    assert.equal(externa[0].id, 7);

    const generic = selectAssets({
      assets: JUSTINO_ASSETS,
      kind: 'casa',
      query: 'tem fotos da casa?',
      limit: 3,
    });
    assert.equal(generic.length, 3);
  });

  it('looksLikeHousePhotoAsk reconhece pedido de foto do lounge mas ignora foto pessoal pro flyer', () => {
    assert.equal(looksLikeHousePhotoAsk('Vc tem imagem da casa do lounge?'), true);
    assert.equal(looksLikeHousePhotoAsk('me mostra o lounge'), true);
    assert.equal(looksLikeHousePhotoAsk('segue minha foto pro flyer de aniversário'), false);
    assert.equal(looksLikeHousePhotoAsk('precisa documento com foto?'), false);
  });

  it('perguntar "tem foto do lounge?" no meio do funil não marca a área automaticamente', () => {
    const patch = parseReservationFieldsFromUserText(
      'Vc tem fotos do lounge pra eu ter ideia?',
      { establishment_id: 1, reservation_date: '2026-12-12', reservation_time: '19:00', quantidade_convidados: 10 },
      []
    );
    assert.equal(patch.area_label, undefined);
    assert.equal(patch.justino_zone, undefined);
  });

  it('tryHousePhotoReply devolve artes e não repete a última pergunta do funil', async () => {
    const fakePool = {
      query: async () => ({ rows: JUSTINO_ASSETS }),
    };
    const res = await tryHousePhotoReply({
      pool: fakePool,
      establishmentId: 1,
      userText: 'Tem imagem da casa do lounge?',
      workingState: { establishment_id: 1, reservation_date: '2026-12-12', reservation_time: '19:00', quantidade_convidados: 10 },
      messageHistory: [
        { role: 'assistant', content: 'Você prefere a área coberta ou a área descoberta?' },
      ],
      funnelActive: true,
      buildNextQuestion: () => 'Você prefere a área coberta ou a área descoberta?',
    });
    assert.ok(res);
    assert.equal(res.artsToSend.length, 3);
    assert.match(res.replyText, /fotos do lounge/i);
    assert.doesNotMatch(res.replyText, /área coberta ou a área descoberta/i);
  });

  it('sameFunnelQuestion detecta repetição do mesmo slot (e-mail + nascimento) com wording diferente', () => {
    const a = 'Qual seu e-mail e data de nascimento?';
    const b = 'Para seguir com a sua reserva, me passa seu e-mail e sua data de nascimento?';
    assert.equal(sameFunnelQuestion(a, b), true);
  });

  it('breakRepeatedFunnelQuestion reformula especificamente o dado faltante e faz handoff após 2 repetições', () => {
    const first = breakRepeatedFunnelQuestion({
      nextQuestion: 'Qual seu e-mail e data de nascimento?',
      messageHistory: [
        { role: 'assistant', content: 'Me passa seu e-mail e sua data de nascimento?' },
        { role: 'user', content: 'hmmm' },
      ],
      workingState: { establishment_id: 1 },
      buildNextQuestion: () => 'Qual seu e-mail e data de nascimento?',
    });
    assert.equal(first.brokeLoop, true);
    assert.equal(Boolean(first.handoff), false);
    assert.match(first.replyText, /e-mail/i);
    assert.match(first.replyText, /15\/08\/1995/);

    const second = breakRepeatedFunnelQuestion({
      nextQuestion: 'Qual seu e-mail e data de nascimento?',
      messageHistory: [
        { role: 'assistant', content: 'Qual seu e-mail e data de nascimento?' },
        { role: 'user', content: 'hmmm' },
        { role: 'assistant', content: 'Pra fechar sua reserva agora, só me manda seu e-mail e sua data de nascimento completa (ex.: 15/08/1995).' },
        { role: 'user', content: 'ainda não entendi' },
      ],
      workingState: { establishment_id: 1 },
      buildNextQuestion: () => 'Qual seu e-mail e data de nascimento?',
    });
    assert.equal(second.handoff, true);
    assert.equal(second.workingState.needs_human_handoff, true);
  });

  it('detectFaqTopicsFromUserText mapeia "Qual estilo de música?" para musica e não para horários', () => {
    const topics = detectFaqTopicsFromUserText('Qual estilo de música?', { establishmentId: 1 });
    assert.ok(topics.includes('musica'));
    assert.ok(!topics.includes('dias_horarios_funcionamento'));
  });

  it('whatsappService.sendImage roteia para Wame (/message/image) quando contexto Wame está ativo', async () => {
    const prevServer = process.env.WAME_SERVER_URL;
    process.env.WAME_SERVER_URL = 'https://us.api-wa.me';
    const calls = [];
    const originalFetch = global.fetch;
    global.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ status: 200, data: { key: { id: 'IMG1' } } }) };
    };
    try {
      await runWithWame({ enabled: true, instanceId: 'justinoKey1' }, () =>
        sendWhatsappImage('5511999998888', {
          link: 'https://res.cloudinary.com/demo/lounge-1.jpg',
          caption: 'Área lounge',
        })
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://us.api-wa.me/justinoKey1/message/image');
      assert.equal(calls[0].body.to, '5511999998888');
      assert.equal(calls[0].body.url, 'https://res.cloudinary.com/demo/lounge-1.jpg');
      assert.equal(calls[0].body.caption, 'Área lounge');
      assert.equal(calls[0].body.provider, 'whatsapp');
    } finally {
      global.fetch = originalFetch;
      if (prevServer == null) delete process.env.WAME_SERVER_URL;
      else process.env.WAME_SERVER_URL = prevServer;
    }
  });

  it('wameService.sendImage rejeita payload sem URL', async () => {
    await assert.rejects(() => sendWameImage('5511999998888', {}), /URL da imagem/i);
  });
});
