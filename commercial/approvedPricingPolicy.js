'use strict';

// Approved commercial policy. Not a runtime catalog or a production activation.
const MODULE_PRICES = Object.freeze({cardapio:15000,reservas:45000,eventos:20000,checkin:10000,promoters:10000,cortesias:5000,whatsapp:25000,sol:35000,campanhas:30000});
const PACKAGES = Object.freeze({
  essencial: Object.freeze({amountCents:15000, modules:Object.freeze(['cardapio'])}),
  gestao: Object.freeze({amountCents:55000, modules:Object.freeze(['cardapio','reservas'])}),
  experiencia: Object.freeze({amountCents:85000, modules:Object.freeze(['cardapio','reservas','eventos','checkin','promoters','cortesias'])}),
  completo: Object.freeze({amountCents:120000, modules:Object.freeze(Object.keys(MODULE_PRICES))})
});
const POLICY = Object.freeze({currency:'BRL',interval:'month',billingUnit:'establishment',setupCents:0,usageModel:'included_plus_overage',usageLimits:null});
module.exports = {MODULE_PRICES, PACKAGES, POLICY};
