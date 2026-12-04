/**
 * Informações adicionais do Pracinha do Seu Justino (places.id = 8).
 * Cada texto é fato para o cliente. A IA cita só o trecho da pergunta.
 */

const PRACINHA_ESTABLISHMENT_ID = 8;
const { pracinhaExclusiveEventsAnswer } = require('./pracinhaExclusiveEvents');

const PRACINHA_FAQS = [
  {
    topic: 'dias_horarios_funcionamento',
    category: 'geral',
    answer:
      'A casa não abre às segundas e terças. Quarta e quinta funciona das 17h à 1h. Sexta funciona das 17h às 3h30. Sábado funciona das 14h às 3h30. Domingo funciona das 14h às 21h. Às sextas e sábados o Apê abre a partir das 23h. A cozinha encerra sempre uma hora antes do fim da casa. A comanda é individual. Entrada e atração mudam conforme o dia, e feriados têm programação própria. Valores e informações podem mudar.',
  },
  {
    topic: 'valores_entrada',
    category: 'geral',
    answer:
      'A entrada depende do dia e do horário de chegada. Quarta e quinta não cobram entrada. Sexta é VIP até as 20h; das 20h às 21h, R$ 20 ou R$ 120 de consumação; das 21h às 22h, R$ 25 ou R$ 140; das 22h à 0h, R$ 30 ou R$ 160; da 0h em diante, R$ 35 ou R$ 180. Sábado é VIP até as 16h; das 16h às 18h, R$ 15 ou R$ 100 de consumação; das 18h às 19h, R$ 20 ou R$ 120; das 19h às 20h, R$ 25 ou R$ 140; das 20h às 22h, R$ 30 ou R$ 160; das 22h em diante, R$ 35 ou R$ 180. Domingo tem couvert artístico de R$ 15. Menor de 18 anos não paga entrada. A entrada com consumação vale para bebidas e comidas, alcoólicas ou não. Se o consumo passar desse valor, paga-se a diferença. Valores sujeitos a alteração.',
  },
  {
    topic: 'informacoes_terca',
    category: 'geral',
    answer:
      'Às terças a Pracinha fica fechada, e a resenha continua no quintal do Seu Justino, com reserva gratuita. O link para reservar é https://wa.link/zvquhg .',
  },
  {
    topic: 'informacoes_quarta',
    category: 'geral',
    answer:
      'Às quartas a casa abre às 17h e fecha à 1h, com comanda individual e entrada livre. Em dezembro a atração é DJ. As reservas são para chegada até as 21h. Em dezembro não há promoção. Cite só o que foi perguntado. Valores e programação podem mudar.',
  },
  {
    topic: 'informacoes_quinta',
    category: 'geral',
    answer:
      'Às quintas a casa abre às 17h e fecha à 1h, com comanda individual e sem entrada. Em dezembro a atração é DJ Brasilidades. As reservas são para chegada até as 21h. Em dezembro não há promoção. Cite só o que foi perguntado. Valores e programação podem mudar.',
  },
  {
    topic: 'informacoes_sexta',
    category: 'geral',
    answer:
      'Às sextas a casa abre às 17h e fecha às 3h30, com comanda individual. O projeto é o Retro Funk, com DJ Funk. A entrada é VIP até as 20h; das 20h às 21h, R$ 20 ou R$ 120 de consumação; das 21h às 22h, R$ 25 ou R$ 140; das 22h à 0h, R$ 30 ou R$ 160; da 0h ao fim da noite, R$ 35 ou R$ 180. As reservas são para chegada até as 21h e o Apê abre a partir das 23h. Em dezembro não há promoção. Cite só o que foi perguntado. Valores podem mudar.',
  },
  {
    topic: 'informacoes_sabado',
    category: 'geral',
    answer:
      'Aos sábados a casa abre às 14h e fecha às 3h30, com comanda individual. O projeto é o Sofrência da Praça: DJ Brasilidades das 16h às 19h, sertanejo das 19h às 23h e DJ Funk das 23h às 3h30. A entrada é VIP até as 16h; das 16h às 18h, R$ 15 ou R$ 100 de consumação; das 18h às 19h, R$ 20 ou R$ 120; das 19h às 20h, R$ 25 ou R$ 140; das 20h às 22h, R$ 30 ou R$ 160; das 22h em diante, R$ 35 ou R$ 180. Nas reservas das 14h às 17h você terá uma mesa com 10 assentos e dois bistrôs de suporte; após as 17h terá uma mesa com 6 assentos (com mesa bistrô caso a mesa ainda não esteja pronta na chegada). O Apê abre a partir das 23h. Em dezembro não há promoção. Cite só o que foi perguntado. Valores e programação podem mudar.',
  },
  {
    topic: 'reservas_assentos_sabado',
    category: 'reserva',
    answer:
      'Nas reservas de sábado das 14h às 17h, você terá uma mesa com 10 assentos e dois bistrôs de suporte, e conforme os convidados forem chegando vamos acomodando todos na sua reserva de acordo com a disponibilidade da casa. Nas reservas após as 17h até o final do dia, você terá uma reserva de mesa com 6 assentos; se ao chegar à casa sua mesa não estiver disponível, disponibilizamos uma mesa bistrô até que sua mesa fique pronta. Como somos um bar-balada, não trabalhamos com o público 100% sentado, mas conforme houver mesas disponíveis a casa vai acomodando todos na sua reserva.',
  },
  {
    topic: 'informacoes_domingo',
    category: 'geral',
    answer:
      'Aos domingos a casa abre às 14h e fecha às 21h, com comanda individual. O projeto é o Nosso Domingo, com DJ Brasilidades. O couvert artístico é de R$ 15. Em dezembro não há promoção. Cite só o que foi perguntado. Valores e programação podem mudar.',
  },
  {
    topic: 'reveillon',
    category: 'evento',
    answer:
      'Em 31/12/2026 o Pracinha abre o Réveillon Pracinha, celebrando 2027. O acesso é só por ingresso, em https://www.ingresse.com/super-reveillon-harmonia-seu-justino-pracinha/ . Não ofereça reserva comum nessa data. O Réveillon tem open food e open bar premium a celebração inteira, com ceia, finger foods, sobremesas, opções da madrugada, bebidas, drinks e cervejas. O cardápio completo está no link de compra. Não invente valor, horário, atração ou item que não esteja neste texto.',
  },
  {
    topic: 'sobre_a_casa',
    category: 'geral',
    answer:
      'A Pracinha do Seu Justino fica na Rua Harmonia, 117, na Vila Madalena, com clima de praça ao ar livre, paisagismo, drinks autorais, petiscos e música ao vivo. Para reserva comum o cliente escolhe entre Balcão ou Praça, e no andar de cima fica o Apê com clima de balada. Somos bar e balada e o público costuma ficar em pé. O público costuma ter de 21 a 35 anos.',
  },
  {
    topic: 'cardapio',
    category: 'cardapio',
    answer:
      'O cardápio digital da Pracinha está em https://www.agilizaiapp.com.br/cardapio/pracinha . A casa serve comidas tradicionais de boteco com toque autoral, porções, chopp e drinks. Trabalhamos com comandas individuais.',
  },
  {
    topic: 'como_funciona_reserva',
    category: 'reserva',
    answer:
      'A reserva de mesa na Pracinha é gratuita. Informe data, horário e quantidade de pessoas e escolha entre Balcão ou Praça. A tolerância de atraso é de 15 minutos e trabalhamos com comandas individuais. De quarta a sexta as reservas são para chegada até as 21h; depois desse horário as mesas reservadas são liberadas. Aos sábados das 14h às 17h você terá uma mesa com 10 assentos e dois bistrôs de suporte; após as 17h terá uma mesa com 6 assentos (com mesa bistrô até sua mesa ficar pronta, se necessário). Como somos um bar-balada, não trabalhamos com o público 100% sentado, mas conforme os convidados chegam e há disponibilidade a casa vai acomodando todos na reserva.',
  },
  {
    topic: 'dress_code',
    category: 'geral',
    answer:
      'O dress code é casual elegante. Evitamos chinelos e bermudas rasgadas.',
  },
  {
    topic: 'comanda',
    category: 'geral',
    answer: 'Trabalhamos com comandas individuais, uma para cada convidado, abertas na entrada. A comanda é de uso e responsabilidade intransferível.',
  },
  {
    topic: 'eventos_corporativos',
    category: 'evento',
    answer:
      'Se o cliente quiser um evento corporativo ou uma confraternização, pergunte se prefere um pacote fechado de comidas e bebidas ou uma reserva simples de mesa, com comandas individuais. No pacote fechado, peça nome, empresa, telefone ou WhatsApp, e-mail, número estimado de participantes, data, horário, o que espera do evento e se prefere retorno por e-mail, WhatsApp ou ligação. Com esses dados completos, passe na hora para uma pessoa da equipe e pare de responder: as condições seguem por e-mail.',
  },
  {
    topic: 'atraso_tolerancia',
    category: 'reserva',
    answer:
      'A reserva tolera 15 minutos depois do horário marcado. Se for atrasar, o cliente deve avisar o quanto antes para a casa ver se a mesa continua disponível. Passado o horário limite, a mesa desocupada é liberada e quem chegar atrasado aguarda em bistrô até haver mesa disponível.',
  },
  {
    topic: 'mesas_assentos',
    category: 'reserva',
    answer:
      'A reserva de mesa não tem custo. Como somos um bar-balada, não trabalhamos com o público 100% sentado, mas conforme os convidados forem chegando e houver mesas disponíveis, a casa vai acomodando todos na sua reserva. Aos sábados das 14h às 17h você terá uma mesa com 10 assentos e dois bistrôs de suporte; após as 17h terá uma reserva de mesa com 6 assentos (e, se ao chegar sua mesa ainda não estiver disponível, disponibilizamos uma mesa bistrô até ficar pronta). Nos demais dias a reserva de mesa funciona com 6 lugares para sentar ou apoiar objetos, e não montamos mesas grandes estilo restaurante.',
  },
  {
    topic: 'areas_mesas_camarotes_diferenca',
    category: 'geral',
    answer:
      'A praça é ampla, com mesas e cadeiras, bistrôs com banquetas e teto retrátil. O parquelet é o deck da frente, com mesas bistrô e algumas banquetas. O Apê é a balada do andar de cima. O fumódromo fica em frente à unidade. Não há espaço kids. Narguilé não entra. Cite só o ambiente que o cliente perguntou.',
  },
  {
    topic: 'reserva_ape',
    category: 'reserva',
    answer:
      'O Apê é a balada do andar de cima, com pista de dança, banheiro feminino e masculino, barman exclusivo, DJ, sofás, mesas de centro e bistrôs de apoio. Dá para conectar o celular na caixa de som. A reserva não tem custo e não há limite de convidados, mas depende de disponibilidade: peça data, horário e quantidade de pessoas antes de confirmar. Aos sábados o Apê fica exclusivo para reservas até as 23h e, depois disso, abre ao público. Se pedirem fotos, envie as fotos do espaço.',
  },
  {
    topic: 'estacionamento',
    category: 'geral',
    answer:
      'Não temos estacionamento próprio. Há um estacionamento ao lado, sem vínculo com a casa. Os valores não são nossos: o cliente confere o preço direto no local.',
  },
  {
    topic: 'delivery',
    category: 'geral',
    answer: 'Não fazemos delivery e não trabalhamos com retirada no local.',
  },
  {
    topic: 'pet',
    category: 'geral',
    answer:
      'A casa é pet friendly e tem área aberta. O pet precisa estar na guia e acompanhado do responsável, para o conforto de todo mundo.',
  },
  {
    topic: 'como_chegar',
    category: 'geral',
    answer:
      'Ficamos na Rua Harmonia, 117, Vila Madalena. As estações de metrô mais próximas são Fradique Coutinho, da linha 4-Amarela, e Vila Madalena, da linha 2-Verde.',
  },
  {
    topic: 'beneficios_aniversario',
    category: 'reserva',
    answer:
      'Na reserva de aniversário, o aniversariante tem entrada VIP para si e um acompanhante, e a condição é a mesma em todos os dias da semana. Pergunte quantos convidados vão e explique só a faixa correspondente. Até 10 convidados, 1 drink. De 11 a 19, 2 drinks. A partir de 20, uma opção entre balde Heineken ou Heineken Ultimate com 10 unidades, Chandon Brut, Rufus ou garrafa de gin nacional. As cortesias não se somam, valem só para aniversário com reserva, são para consumo no dia e dentro da casa e dependem da disponibilidade. Na reserva garantimos até 6 lugares sentados; acima disso, o restante do grupo segue o fluxo da casa. Benefícios sujeitos a alteração.',
  },
  {
    topic: 'beneficios_despedida',
    category: 'reserva',
    answer:
      'Em despedida, festa pós-casamento e outras comemorações, o anfitrião e um acompanhante têm entrada VIP. Com até 15 convidados, 1 drink de cortesia. A partir de 20 convidados, o anfitrião escolhe uma opção: garrafa de Chandon Brut, balde de Heineken com 10 unidades, garrafa de Gin 142, Rufus ou garrafa de Vodka Belvedere. Os benefícios não são cumulativos e dependem da disponibilidade.',
  },
  {
    topic: 'happy_hour',
    category: 'reserva',
    answer:
      'No happy hour, a partir de 20 convidados, o anfitrião escolhe uma opção: garrafa de Chandon Brut, balde de Heineken com 10 unidades ou garrafa de Gin 142. O benefício não é cumulativo e depende da disponibilidade.',
  },
  {
    topic: 'flyer_aniversario',
    category: 'reserva',
    answer:
      'Se o cliente quiser flyer da reserva, peça uma foto e a reserva finalizada. O modelo é o padrão da casa. Quando a foto chegar, avise que a equipe produz o flyer e envia no WhatsApp, e passe o pedido para uma pessoa da casa.',
  },
  {
    topic: 'historia',
    category: 'geral',
    answer:
      'A decoração dá a sensação de uma praça ao ar livre, com paisagismo, DJ e música ao vivo. À noite o clima é descontraído, para drinks autorais e comidas tradicionais com um toque da casa. Serve para aniversário, despedida e happy hour. No fim de semana o after sobe para o Apê do Justino, no segundo andar, com clima de balada, sofás e luz baixa.',
  },
  {
    topic: 'menores_criancas',
    category: 'geral',
    answer:
      'Menor de 18 anos só entra acompanhado do responsável legal e pode ficar até as 23h, como prevê o ECA. Menor não paga entrada e não abre comanda. É proibido vender ou deixar consumir bebida alcoólica para menor.',
  },
  {
    topic: 'area_kids',
    category: 'geral',
    answer: 'Não temos espaço kids.',
  },
  {
    topic: 'musica',
    category: 'geral',
    answer:
      'A atração e a programação mudam por dia. Em dezembro, quarta tem DJ e quinta tem DJ Brasilidades. Sexta é Retro Funk, com DJ Funk. Sábado é Sofrência da Praça: DJ Brasilidades das 16h às 19h, sertanejo das 19h às 23h e DJ Funk das 23h às 3h30. Domingo é Nosso Domingo, com DJ Brasilidades. Cite só o dia perguntado. Se pedirem artista ou horário de uma data específica sem ficha do dia, confirme com a equipe.',
  },
  {
    topic: 'acessibilidade',
    category: 'geral',
    answer:
      'A casa recebe pessoas com deficiência ou mobilidade reduzida e tem as adaptações para acesso e conforto, incluindo rampas e banheiros adaptados.',
  },
  {
    topic: 'estrutura_funcionamento',
    category: 'geral',
    answer:
      'A casa tem área aberta, área coberta, área pet friendly e área para fumar em frente à unidade. A cozinha encerra sempre uma hora antes do fim da casa. O local tem acessibilidade, com rampas e banheiros adaptados.',
  },
  {
    topic: 'entrada_bebidas',
    category: 'geral',
    answer: 'Não é permitida a entrada de bebidas de fora.',
  },
  {
    topic: 'taxa_rolha',
    category: 'geral',
    answer: 'A taxa de rolha é R$ 120 para rótulos que a casa não vende.',
  },
  {
    topic: 'narguile',
    category: 'geral',
    answer: 'Não é permitido usar narguilé em nenhuma área da casa, nem trazer o aparelho.',
  },
  {
    topic: 'regras_bolo',
    category: 'geral',
    answer:
      'A casa não fornece bolo. Bolo de até 2 kg pode entrar. Para gelar, precisa de nota fiscal com data de fabricação e de validade. Sem isso, ou se for bolo caseiro, o bolo fica na mesa. Docinhos não entram. Decoração pode, se ficar na mesa e não tiver logo ou marca. Não fornecemos vela. Fornecemos pratinho e talher.',
  },
  {
    topic: 'guarda_volume',
    category: 'geral',
    answer:
      'Não temos guarda-volumes nem chapelaria. O cliente cuida dos próprios pertences. O que for esquecido na casa é de responsabilidade de quem trouxe.',
  },
  {
    topic: 'formas_pagamento',
    category: 'geral',
    answer:
      'No crédito aceitamos Visa, Elo, American Express, Mastercard e Diners Club International. No débito, Visa, Elo, Maestro e Mastercard. Também aceitamos vale-refeição Sodexo e Alelo.',
  },
  {
    topic: 'vagas_emprego',
    category: 'geral',
    answer:
      'Por aqui não recebemos currículo. O envio para avaliação é no rh@ideiaum.com.br. No momento não há atendimento por telefone para vaga.',
  },
  {
    topic: 'parcerias',
    category: 'geral',
    answer: 'Material de parceria vai para luisfelipe@ideiaum.com.br.',
  },
  {
    topic: 'compras_fornecedor',
    category: 'geral',
    answer:
      'Por aqui não recebemos link de compra nem pedido para adquirir produto. O material para avaliação vai para comprador@ideiaum.com.br. Nesse assunto há atendimento por telefone. Banda ou artista envia material e valor de cachê pelo formulário de curadoria em https://forms.gle/qYspmAcsn78bSd7g6 .',
  },
  {
    topic: 'cancelamento_reserva',
    category: 'reserva',
    answer:
      'Se pedirem cancelamento, primeiro pergunte o motivo com calma e confirme se a pessoa quer mesmo cancelar. Quando couber, ofereça remarcar e lembre um benefício da casa. Só cancele depois que o cliente confirmar que quer cancelar de vez.',
  },
  {
    topic: 'eventos_exclusivos_dezembro',
    category: 'evento',
    answer: pracinhaExclusiveEventsAnswer(),
  },
  {
    topic: 'promocoes',
    category: 'geral',
    answer:
      'Em dezembro a casa não tem promoções.',
  },
  {
    topic: 'documento_entrada',
    category: 'geral',
    answer:
      'Para entrar é preciso documento oficial com foto, físico ou no aplicativo. Foto ou print do documento não são aceitos. Estrangeiros apresentam passaporte ou documento oficial.',
  },
  {
    topic: 'contatos',
    category: 'geral',
    answer:
      'O telefone e WhatsApp de reservas é (11) 2305-0938, com atendimento todos os dias das 8h30 às 18h30. O Instagram é @pracinhadoseujustino, o e-mail é reservas@pracinhadoseujustino.com.br e o site é http://pracinhadoseujustino.com.br/ .',
  },
  {
    topic: 'beneficios_programas',
    category: 'geral',
    answer:
      'A casa tem parceria com o Duo Gourmet, do Banco Inter.',
  },
];

const LEGACY_TOPICS_TO_RETIRE = [
  'flyer_de_aniversario_convite_de_aniversario',
  'mencao_story',
  'programacao_01_11',
  'programacao_02_11',
  'programacao_15_11',
  'programacao_19_11',
  'programacao_20_11',
  'programacao_21_11',
  'programacao_22_11',
  // Data passada e promoções pausadas em dezembro: a ficha `promocoes` responde.
  'programacao_27_11',
  'promocoes_chopp',
];

function detectPracinhaFaqTopics(normalized) {
  const text = String(normalized || '');
  if (!text) return [];
  const topics = [];
  const add = (topic) => {
    if (topic && !topics.includes(topic)) topics.push(topic);
  };

  if (!topics.length && /\bsabad[oa]s?\b/.test(text)) {
    add('informacoes_sabado');
    if (/\b(mesa|mesas|bistro|assent|sentad|em pe|lugar|lugares|reserv\w*)\b/.test(text)) {
      add('reservas_assentos_sabado');
    }
  }
  if (/\b(mesa|mesas|assento|sentar|sentado|em pe|bistro)\b/.test(text) && !/\bsabad/.test(text)) {
    add('mesas_assentos');
  }
  if (/\b(ape|andar de cima|andar superior)\b/.test(text)) add('reserva_ape');
  if (/\brolha\b/.test(text)) add('taxa_rolha');
  if (/\bparceria\b/.test(text)) add('parcerias');
  if (
    /\b(historia da casa|como e a casa|como funciona a casa|sobre a pracinha|sobre a casa|estilo da casa)\b/.test(
      text
    )
  ) {
    add('sobre_a_casa');
    add('historia');
  }
  if (/\bcomo funciona (a )?reserva\b|\bcomo reservar\b|\breserva de mesa\b/.test(text)) {
    add('como_funciona_reserva');
    add('mesas_assentos');
  }
  if (/\b(despedida|pos[- ]?casamento|cha de lingerie)\b/.test(text)) add('beneficios_despedida');
  if (/\bhappy hour\b/.test(text)) add('happy_hour');
  if (/\b(?:11|17)[\/.\-]12\b|\bevento exclusivo\b|\bcasa exclusiva\b/.test(text)) {
    add('eventos_exclusivos_dezembro');
  }
  if (/\b(promoc\w*|promo|open chopp|open bar|double drink|chopp pela metade|em dobro|descontos?)\b/.test(text)) {
    add('promocoes');
  }
  if (/\b(instagram|insta|site|telefone fixo|contato da casa)\b/.test(text)) add('contatos');
  if (/\b(documento|rg|cnh|passaporte|identidade)\b/.test(text)) add('documento_entrada');

  return topics;
}

module.exports = {
  PRACINHA_ESTABLISHMENT_ID,
  PRACINHA_FAQS,
  LEGACY_TOPICS_TO_RETIRE,
  detectPracinhaFaqTopics,
};
