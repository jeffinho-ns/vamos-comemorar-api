'use strict';

/**
 * Classifica cada ficha de "Informações adicionais" em 3 papéis reais:
 * - reply: fato curto, direto e autocontido que pode ser enviado direto.
 * - reference: tabela multi-dia, condicional, mista ou densa que serve como
 *   informação de referência para a SOL formular uma resposta natural e
 *   contextualizada (NUNCA copiar e colar inteira no WhatsApp).
 * - instruction: orientação operacional para a SOL executar passo a passo.
 */

const COACHING_PATTERNS = [
  /^(se (?:pedirem|perguntarem|solicitarem|o cliente (?:quiser|pedir|perguntar|solicitar)))\b/i,
  /^quando (?:pedirem|couber|a reserva)\b/i,
  /\b(primeiro pergunte|pergunte o motivo|pergunte se|sempre pergunt\w*|peça |pede |ofereça remarcar|ofereca remarcar|lembre um benef[ií]cio)\b/i,
  /\b(não ofereça|nao ofereça|nunca ofereça|não envie|nao envie|só sai depois|so sai depois|só cancele|so cancele)\b/i,
  /\b(cite s[oó]|diga s[oó]|fale s[oó]|informe s[oó]|responda s[oó]|passe na hora|passe o atendimento|pare de responder|siga o fluxo|avise que)/i,
  /\b(após se apresentar|depois de se apresentar)\b/i,
  /\bantes de (enviar|passar|confirmar o link|mandar)\b/i,
  /\b(fora do que est(?:á|a|iver) (?:neste texto|nas fichas)|confirme (?:com a equipe|prato ou pre[çc]o com a equipe))\b/i,
  /\bao fechar a reserva,\s*(ofere[çc]a|pe[çc]a|envie|mande)\b/i,
];

const INLINE_COACHING_PATTERNS = [
  /,\s*se perguntarem\s*,/gi,
  /\(\s*se perguntarem\s*\)/gi,
  /,\s*se o cliente perguntar\s*,/gi,
  /,\s*se pedirem\s*,/gi,
  /\bse perguntarem,\s*/gi,
];

const WEEKDAY_PATTERNS = [
  { key: 'segunda', label: 'segunda-feira', re: /\bsegunda(?:s|-feira)?\b/i },
  { key: 'terca', label: 'terça-feira', re: /\bter[çc]a(?:s|-feira)?\b/i },
  { key: 'quarta', label: 'quarta-feira', re: /\bquarta(?:s|-feira)?\b/i },
  { key: 'quinta', label: 'quinta-feira', re: /\bquinta(?:s|-feira)?\b/i },
  { key: 'sexta', label: 'sexta-feira', re: /\bsexta(?:s|-feira)?\b/i },
  { key: 'sabado', label: 'sábado', re: /\bs[áa]bado(?:s)?\b/i },
  { key: 'domingo', label: 'domingo', re: /\bdomingo(?:s)?\b/i },
];

const WEEKDAY_BY_JS_DAY = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

const CONDITIONAL_REFERENCE_RE =
  /\b(depende do dia|mudam? (?:por|conforme o) dia|conforme o dia|depende de quantas pessoas|at[ée]\s+\d+\s+convidados|a partir de\s+\d+)\b/i;

const FACT_RE = /R\$\s?\d|https?:\/\/|\b\d{1,2}h\b|\b\d{1,2}:\d{2}\b|\brua\b|\bavenida\b|@[\w.-]+\.[a-z]{2,}/i;

const INSTRUCTION_PREFIX_RE = /^(?:REGRA|INSTRU(?:Ç|C)ÃO|ORIENTA(?:Ç|C)ÃO)\s*:\s*/i;

const MAX_DIRECT_REPLY_CHARS = 260;
const MAX_DIRECT_REPLY_SENTENCES = 3;

function stripInstructionPrefix(answer) {
  return String(answer || '').replace(INSTRUCTION_PREFIX_RE, '').trim();
}

function splitFaqSentences(text) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  if (!raw) return [];
  return raw
    .split(/\n+/)
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      return trimmed.split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ0-9"“])/);
    })
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function hasInlineCoaching(text) {
  const value = String(text || '');
  return INLINE_COACHING_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(value);
  });
}

function stripInlineCoaching(text) {
  let out = String(text || '');
  for (const pattern of INLINE_COACHING_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, ' ');
  }
  return out
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function countWeekdaysMentioned(text) {
  const raw = String(text || '');
  let count = 0;
  for (const day of WEEKDAY_PATTERNS) {
    if (day.re.test(raw)) count += 1;
  }
  return count;
}

function isCoachingSentence(sentence) {
  const text = String(sentence || '').trim();
  if (!text) return false;
  const coaching = COACHING_PATTERNS.some((pattern) => pattern.test(text));
  if (!coaching) return false;
  const startsAsInstruction =
    /^(se pedirem|se perguntarem|se o cliente|quando couber|quando pedirem|cite s[oó]|diga s[oó]|fale s[oó]|não ofereça|nao ofereça|fora do que|ao fechar a reserva)/i.test(
      text
    );
  if (FACT_RE.test(text) && !startsAsInstruction) return false;
  return true;
}

function analyzeFaqAnswer(answer) {
  const cleaned = stripInstructionPrefix(answer);
  const sentences = splitFaqSentences(cleaned);
  const coaching = [];
  const speech = [];
  for (const sentence of sentences) {
    if (isCoachingSentence(sentence)) coaching.push(sentence);
    else speech.push(sentence);
  }
  const inlineCoaching = hasInlineCoaching(cleaned);
  const mode = !coaching.length && !inlineCoaching ? 'reply' : !speech.length ? 'instruction' : 'mixed';
  const execute =
    mode === 'instruction' ||
    (mode === 'mixed' &&
      coaching.length >= speech.length &&
      isCoachingSentence(sentences[0] || ''));

  const weekdaysMentioned = countWeekdaysMentioned(cleaned);
  const isMultiDay = weekdaysMentioned >= 2;
  const isConditional = CONDITIONAL_REFERENCE_RE.test(cleaned);
  const isDense = cleaned.length > MAX_DIRECT_REPLY_CHARS || sentences.length > MAX_DIRECT_REPLY_SENTENCES;
  const hasAnyCoaching = coaching.length > 0 || inlineCoaching;

  const role = execute
    ? 'instruction'
    : isMultiDay || isConditional || isDense || hasAnyCoaching
      ? 'reference'
      : 'reply';

  const sanitizedSpeech = speech.map((line) => stripInlineCoaching(line)).filter(Boolean);

  return {
    mode,
    role,
    execute,
    canSendDirectly: role === 'reply',
    needsAi: role !== 'reply',
    isMultiDay,
    isConditional,
    hasInlineCoaching: inlineCoaching,
    speech: sanitizedSpeech.join(' ').trim(),
    coaching: coaching.join(' ').trim(),
    cleaned,
  };
}

function shouldExecuteAsInstruction(answer) {
  return analyzeFaqAnswer(answer).execute;
}

function canReplyDirectlyFromFaq(answer) {
  return analyzeFaqAnswer(answer).canSendDirectly;
}

function customerFacingFaqText(answer) {
  const analyzed = analyzeFaqAnswer(answer);
  if (analyzed.execute) return '';
  if (analyzed.mode === 'reply') return String(answer || '').trim();
  return analyzed.speech;
}

function weekdayFromIso(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || '').trim());
  if (!match) return '';
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0));
  if (Number.isNaN(dt.getTime())) return '';
  return WEEKDAY_BY_JS_DAY[dt.getUTCDay()] || '';
}

function weekdayFromText(text) {
  const raw = String(text || '');
  for (const day of WEEKDAY_PATTERNS) {
    if (day.re.test(raw)) return day.key;
  }
  return '';
}

function weekdayLabel(weekdayKey) {
  const found = WEEKDAY_PATTERNS.find((day) => day.key === weekdayKey);
  return found ? found.label : '';
}

/**
 * Descobre o dia da semana em foco na conversa:
 * 1) pergunta atual; 2) data da reserva em andamento; 3) mensagens recentes.
 */
function detectConversationWeekday({ userText = '', history = [], workingState = {}, focusIso = '' } = {}) {
  const fromCurrent = weekdayFromText(userText);
  if (fromCurrent) return fromCurrent;

  const iso =
    focusIso ||
    workingState?.reservation_date ||
    workingState?.pending_reservation_date_iso ||
    '';
  const fromIso = weekdayFromIso(iso);
  if (fromIso) return fromIso;

  const recent = [...(history || [])].slice(-6).reverse();
  for (const msg of recent) {
    const found = weekdayFromText(msg?.content || '');
    if (found) return found;
  }
  return '';
}

/**
 * Fallback limpo para fichas de referência quando a IA não estiver disponível
 * (ex.: ambiente de teste offline). Nunca vaza "se perguntarem" nem despeja
 * todos os dias da semana quando já sabemos o dia em foco.
 */
function wantsProgramDetail(userText) {
  return /atra[cç][oõ]es?|programa[cç][aã]o|o que (?:vai |tem |rola )|que rola|estilo musical|qual a banda|que banda/i.test(
    String(userText || '')
  );
}

function sentenceMentionsOtherWeekday(sentence, focusWeekday) {
  return WEEKDAY_PATTERNS.some((day) => day.key !== focusWeekday && day.re.test(sentence));
}

function fallbackReferenceReply(answer, { focusWeekday = '', userText = '' } = {}) {
  const analyzed = analyzeFaqAnswer(answer);
  const sentences = splitFaqSentences(analyzed.speech);
  if (!sentences.length) return '';

  if (focusWeekday) {
    const dayObj = WEEKDAY_PATTERNS.find((d) => d.key === focusWeekday);
    if (dayObj) {
      const matching = sentences.filter((sentence) => dayObj.re.test(sentence));
      if (matching.length) {
        const disclaimer = sentences.find((sentence) =>
          /valores (?:sujeitos|e (?:condi|program))|podem mudar/i.test(sentence)
        );
        const programSentences = wantsProgramDetail(userText)
          ? sentences.filter(
              (sentence) =>
                /pagode|\bdj\b|sertanejo|projeto é|ao vivo|show/i.test(sentence) &&
                !sentenceMentionsOtherWeekday(sentence, focusWeekday) &&
                !matching.includes(sentence)
            )
          : [];
        const picked = [...matching, ...programSentences];
        if (disclaimer && !picked.includes(disclaimer)) picked.push(disclaimer);
        return picked.join(' ').trim();
      }
    }
  }

  return sentences.join(' ').trim();
}

function looksLikePolicyQuestion(text) {
  const line = String(text || '').trim();
  if (!line) return true;
  if (line.length < 90 && /pode me explicar|o que (é|e)|como funciona|me fala sobre|sobre cancelamento/i.test(line)) {
    return true;
  }
  return false;
}

function userLines(userText, history = []) {
  return [...(history || []), { role: 'user', content: userText }]
    .filter((item) => item && item.role !== 'assistant')
    .map((item) => String(item.content || '').trim())
    .filter(Boolean);
}

function clientAlreadyExplained(userText, history) {
  return userLines(userText, history).some((line) => !looksLikePolicyQuestion(line) && line.length > 18);
}

function assistantAlreadyAskedToConfirm(history) {
  return (history || []).some(
    (item) =>
      item?.role === 'assistant' &&
      /quer mesmo cancelar|remarcar/i.test(String(item.content || ''))
  );
}

function isCancelConfirmation(line) {
  const text = String(line || '').trim();
  if (!text || looksLikePolicyQuestion(text)) return false;
  if (/^(n[aã]o|nao)\b/i.test(text)) return false;
  if (/remarcar|outro dia|adiar/i.test(text) && !/cancel/i.test(text)) return false;
  if (/^(sim|ok|isso|confirma|confirmo|pode|quero)$/i.test(text)) return true;
  if (/^(cancela|cancelar)$/i.test(text)) return true;
  return /\b(quero cancelar|pode cancelar|cancela de vez|cancelar de vez|confirmo o cancelamento)\b/i.test(
    text
  );
}

function clientConfirmedCancel(userText, history) {
  if (!assistantAlreadyAskedToConfirm(history)) return false;
  return isCancelConfirmation(userText);
}

/**
 * Próximo passo da orientação, em fala de WhatsApp, quando o modelo não entra.
 * Nunca devolve o texto da ficha.
 */
function fallbackInstructionReply(answer, userText = '', history = []) {
  const analyzed = analyzeFaqAnswer(answer);
  const text = `${analyzed.coaching} ${analyzed.cleaned}`.trim();

  if (/cancel/i.test(text) && /pergunte o motivo/i.test(text)) {
    if (!clientAlreadyExplained(userText, history)) {
      return 'Claro. Me conta o motivo, com calma? Quero entender o que aconteceu antes de seguir.';
    }
    if (!clientConfirmedCancel(userText, history)) {
      return 'Entendi. Você quer mesmo cancelar, ou prefere que eu veja outro dia pra remarcar?';
    }
    return 'Combinado. Vou chamar uma pessoa da equipe para te mostrar o procedimento do cancelamento.';
  }

  if (/já conhece/i.test(text) && /pergunt/i.test(text)) {
    const alreadyTalking = (history || []).some((item) => item?.role === 'assistant');
    const midReservation = userLines(userText, history).some((line) =>
      /\b(reserv\w*|data|horario|horário|pessoas|convidados|anivers[aá]rio|mesa|coberta|descoberta)\b/i.test(
        line
      )
    );
    if (alreadyTalking || midReservation) {
      return 'Me conta o que você quer saber, que eu te oriento por aqui.';
    }
    return 'Oi! Você já conhece a casa?';
  }

  if (/flyer/i.test(text) && /foto/i.test(text)) {
    return 'Quando a reserva de aniversário estiver fechada, eu monto um flyer pra você. Me manda uma foto que a equipe produz e te envia aqui.';
  }

  const preference = text.match(/pergunte se prefere ([^.?]{8,160})/i);
  if (preference) {
    return `Claro. Você prefere ${preference[1].trim()}?`;
  }

  const ask = text.match(
    /pergunte\s+((?:o|a|se|qual|quais|como|quantas|quando)\s+[^.]{4,120})/i
  );
  if (ask) {
    const core = ask[1].replace(/\s+com calma\b/i, '').trim();
    return `Claro. Me conta ${core}?`.replace(/\?\?$/, '?');
  }

  return 'Me conta um pouco melhor o que você precisa, que eu te oriento por aqui.';
}

function replyLeaksInstruction(reply, answer) {
  const spoken = String(reply || '').toLowerCase().replace(/\s+/g, ' ');
  const source = stripInstructionPrefix(answer).toLowerCase().replace(/\s+/g, ' ');
  if (!spoken) return false;
  if (/\b(se perguntarem|cite s[oó]|diga s[oó]|a ficha diz|segundo a ficha)\b/i.test(spoken)) {
    return true;
  }
  if (!source) return false;
  const needle = source.slice(0, 42);
  return needle.length > 24 && spoken.includes(needle);
}

module.exports = {
  analyzeFaqAnswer,
  shouldExecuteAsInstruction,
  canReplyDirectlyFromFaq,
  customerFacingFaqText,
  fallbackInstructionReply,
  fallbackReferenceReply,
  detectConversationWeekday,
  weekdayLabel,
  stripInlineCoaching,
  replyLeaksInstruction,
  isCoachingSentence,
  stripInstructionPrefix,
};
