'use strict';

const {
  analyzeFaqAnswer,
  fallbackInstructionReply,
  fallbackReferenceReply,
  replyLeaksInstruction,
  stripInlineCoaching,
  weekdayLabel,
} = require('./faqAnswerRole');
const {
  getModelForTask,
  applyOutputLimit,
  MODEL_FALLBACK,
  MODEL_ECONOMY,
} = require('./openAiConfig');
const { recordOpenAiUsageSafe } = require('./aiUsageRepository');

function runningUnderNodeTest() {
  return process.execArgv.includes('--test') || process.argv.includes('--test');
}

function modelAllowed() {
  if (runningUnderNodeTest()) return false;
  if (String(process.env.FAQ_INSTRUCTION_MODEL || '').trim() === '0') return false;
  return Boolean(String(process.env.OPENAI_API_KEY || '').trim());
}

function buildWorkingContextLine(workingState = {}, focusWeekday = '') {
  const parts = [];
  const label = weekdayLabel(focusWeekday);
  if (label) parts.push(`dia da semana em foco: ${label}`);
  if (workingState?.reservation_date) parts.push(`data da reserva: ${workingState.reservation_date}`);
  if (workingState?.reservation_time) parts.push(`horário: ${workingState.reservation_time}`);
  if (workingState?.quantidade_convidados) parts.push(`pessoas: ${workingState.quantidade_convidados}`);
  if (workingState?.area_label) parts.push(`área: ${workingState.area_label}`);
  return parts.length
    ? `\nCONTEXTO ATIVO DA CONVERSA/RESERVA: ${parts.join(' | ')}.`
    : '';
}

function buildInstructionPrompt(establishmentName, cards, { workingState = {}, focusWeekday = '' } = {}) {
  const house = establishmentName ? ` do ${establishmentName}` : '';
  const body = cards
    .map((card) => {
      const analyzed = analyzeFaqAnswer(card.answer);
      const roleTag =
        analyzed.role === 'instruction'
          ? 'ORIENTAÇÃO INTERNA'
          : analyzed.role === 'reference'
            ? 'INFORMAÇÃO DE REFERÊNCIA'
            : 'FATO DIRETO';
      const title = card.topic ? `Ficha (${roleTag}): ${card.topic}` : `Ficha (${roleTag})`;
      return `${title}\n${analyzed.cleaned}`;
    })
    .join('\n\n');

  const contextLine = buildWorkingContextLine(workingState, focusWeekday);

  return `Você é a Sol, anfitriã humana no WhatsApp${house}. Responda como uma inteligência artificial de verdade, em prosa natural, curta (1 a 3 frases), calorosa e direta — nunca como chatbot de copiar e colar.

COMO USAR AS FICHAS ABAIXO:
1. Ficha marcada como INFORMAÇÃO DE REFERÊNCIA: é conhecimento base para você consultar e responder SOMENTE o que o cliente perguntou agora.
   - Se o contexto/histórico já define o dia da semana (ex.: sábado), responda APENAS sobre esse dia. NUNCA despeje valores, horários ou regras de terça, quarta, quinta, sexta e domingo juntos.
   - Se a regra muda conforme o dia e o cliente ainda não disse qual dia quer ir, pergunte de forma leve para qual dia ele está pensando (ou dê um resumo bem curto sem paredão de texto).
   - Se o cliente perguntou um detalhe específico (ex.: nome da banda, se tem comanda, valor da entrada, feijoada), responda apenas esse ponto com naturalidade.
2. Ficha marcada como ORIENTAÇÃO INTERNA (ou trechos como "se perguntarem", "cite só", "diga só", "ofereça", "não ofereça", "pergunte o motivo", "confirme com a equipe", "ao fechar a reserva"): isso é instrução PARA VOCÊ, nunca fala para o cliente.
   - Obedeça internamente e execute só o próximo passo.
   - PROIBIDO repetir ou vazar expressões como "se perguntarem", "cite só", "diga só", "a ficha diz", "não está informado".
3. Ficha marcada como FATO DIRETO: entregue o fato exato em tom humano.
4. PRECISÃO FACTUAL: nunca invente preço, horário, link, atração ou regra fora das fichas. Se faltar um detalhe específico (como o nome exato da banda do dia), informe de forma natural o que existe na ficha e diga em uma frase fluida que vai confirmar esse detalhe com a equipe.
5. No cancelamento: peça o motivo, depois confirme se quer cancelar ou remarcar; quando confirmar, avise que vai chamar alguém da equipe para o procedimento.
6. Não use listas, bullets nem numeração. Não faça a pergunta de fechamento de reserva no final (o sistema retoma o próximo passo da reserva automaticamente quando couber).${contextLine}

${body}`;
}

function resolveCandidateModels() {
  const primary = getModelForTask('instruction');
  const candidates = [primary, MODEL_FALLBACK, MODEL_ECONOMY].filter(Boolean);
  return [...new Set(candidates)];
}

async function generateInstructionReply({
  cards,
  userText,
  history = [],
  establishmentName = '',
  workingState = {},
  focusWeekday = '',
  pool = null,
  establishmentId = null,
  pathLabel = 'faq_instruction',
}) {
  const OpenAI = require('openai');
  const key = String(process.env.OPENAI_API_KEY || '').trim();
  if (!key) throw new Error('OPENAI_API_KEY não definida.');

  const recent = (history || [])
    .slice(-6)
    .map((item) => `${item.role === 'assistant' ? 'Host' : 'Cliente'}: ${item.content}`)
    .join('\n');
  const question = String(userText || '').trim();
  const systemPrompt = buildInstructionPrompt(establishmentName, cards, {
    workingState,
    focusWeekday,
  });
  const userMessage = recent
    ? `Histórico recente:\n${recent}\n\nMensagem atual do cliente: ${question}`
    : question;

  const client = new OpenAI({ apiKey: key });
  const candidates = resolveCandidateModels();
  let lastError = null;

  for (const modelName of candidates) {
    try {
      const payload = applyOutputLimit(
        {
          model: modelName,
          messages: [
            { role: 'system', content: systemPrompt + '\nUse somente fatos explicitamente confirmados nas fichas. Não invente documentos, autorizações ou exigências; informe o que falta confirmar sem prometer contato. Não cumprimente novamente se já houver resposta do Host no histórico. Se cumprimentar no primeiro turno, use o horário informado pelo sistema ou omita a saudação.' },
            { role: 'user', content: userMessage },
          ],
        },
        'conversational'
      );
      if (!/^gpt-[56](\b|[-.])/i.test(String(modelName))) {
        payload.temperature = 0.35;
      }

      const completion = await client.chat.completions.create(payload);
      await recordOpenAiUsageSafe(pool, {
        path: pathLabel,
        establishmentId,
        model: modelName,
        usage: completion?.usage,
        requestId: completion?.id ?? null,
      });
      const reply = String(completion?.choices?.[0]?.message?.content || '').trim();
      if (!reply) throw new Error('Resposta vazia.');
      const cleaned = stripInlineCoaching(reply);
      const continued = (history || []).some(m => m.role === 'assistant');
      const simulated = /^Hoje é \d{2}\/\d{2}\/\d{4}, agora são (\d{2}):\d{2}\./.exec(question);
      const hour = simulated ? Number(simulated[1]) : Number(new Intl.DateTimeFormat('en-GB', {timeZone:'America/Sao_Paulo',hour:'2-digit',hourCycle:'h23'}).format(new Date()));
      const correct = hour >= 5 && hour < 12 ? 'Bom dia' : hour >= 12 && hour < 18 ? 'Boa tarde' : 'Boa noite';
      return cleaned.replace(/^(?:bom dia|boa tarde|boa noite)[!,.\s]+/i, continued ? '' : correct + '! ').trim();
    } catch (error) {
      lastError = error;
      console.warn(`[faqInstructionReply] modelo ${modelName} falhou:`, error.message);
    }
  }

  throw lastError || new Error('Nenhum modelo respondeu para a ficha.');
}

async function executeFaqInstruction({
  cards,
  userText,
  history = [],
  establishmentName = '',
  workingState = {},
  focusWeekday = '',
  pool = null,
  establishmentId = null,
}) {
  const list = (cards || []).filter((card) => String(card?.answer || '').trim());
  const joined = list.map((card) => card.answer).join('\n');
  if (!list.length) {
    return { text: '', usedModel: false };
  }

  const cancelScript = /cancel/i.test(joined) && /pergunte o motivo/i.test(joined);
  if (cancelScript) {
    return {
      text: fallbackInstructionReply(joined, userText, history),
      usedModel: false,
    };
  }

  if (modelAllowed()) {
    try {
      const generated = await generateInstructionReply({
        cards: list,
        userText,
        history,
        establishmentName,
        workingState,
        focusWeekday,
        pool,
        establishmentId,
        pathLabel: 'faq_instruction',
      });
      const leaks = list.some((card) => replyLeaksInstruction(generated, card.answer));
      if (generated && !leaks) {
        return { text: generated, usedModel: true };
      }
    } catch (error) {
      console.warn('[faqInstructionReply] modelo indisponível:', error.message);
    }
  }

  return {
    text: fallbackInstructionReply(joined, userText, history),
    usedModel: false,
  };
}

/**
 * Compõe uma resposta humana e contextualizada a partir de fichas de
 * referência (tabelas por dia, fichas densas ou mistas) usando a IA.
 * Em fallback offline, extrai o dia em foco e limpa notas internas.
 */
async function composeFaqReferenceReply({
  cards,
  userText,
  history = [],
  establishmentName = '',
  workingState = {},
  focusWeekday = '',
  pool = null,
  establishmentId = null,
}) {
  const list = (cards || []).filter((card) => String(card?.answer || '').trim());
  if (!list.length) {
    return { text: '', usedModel: false };
  }

  if (modelAllowed()) {
    try {
      const generated = await generateInstructionReply({
        cards: list,
        userText,
        history,
        establishmentName,
        workingState,
        focusWeekday,
        pool,
        establishmentId,
        pathLabel: 'faq_reference',
      });
      if (generated && !/\b(se perguntarem|cite s[oó]|diga s[oó]|a ficha diz)\b/i.test(generated)) {
        return { text: generated, usedModel: true };
      }
    } catch (error) {
      console.warn('[faqInstructionReply] composição de referência indisponível:', error.message);
    }
  }

  const fallback = list
    .map((card) => fallbackReferenceReply(card.answer, { focusWeekday, userText }))
    .filter(Boolean)
    .join('\n\n');
  return {
    text: stripInlineCoaching(fallback),
    usedModel: false,
  };
}

module.exports = {
  executeFaqInstruction,
  composeFaqReferenceReply,
  buildInstructionPrompt,
  modelAllowed,
};
