'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {previewPricing} = require('../../commercial/pricingPreview');
const {MODULE_PRICES, PACKAGES} = require('../../commercial/approvedPricingPolicy');
test('approved totals and package discounts',()=>{
 assert.equal(Object.values(MODULE_PRICES).reduce((a,b)=>a+b,0),195000);
 for(const [packageKey,amount] of Object.entries({essencial:15000,gestao:55000,experiencia:85000,completo:120000})){
  const q=previewPricing({establishments:[{reference:'house-a',packageKey}]});
  assert.equal(q.totalCents,amount); assert.equal(q.setupCents,0); assert.equal(q.checkoutEnabled,false);
 }
});
test('complete billed per establishment',()=>{
 const q=previewPricing({establishments:[{reference:'a',packageKey:'completo'},{reference:'b',packageKey:'completo'}]});
 assert.equal(q.totalCents,240000);assert.equal(q.lines[0].discountCents,75000);
});
test('reject invalid modules, dependencies and duplicate establishments',()=>{
 for(const modules of [['sol'],['campanhas'],['checkin'],['promoters'],['cortesias'],['justino360'],['__proto__']]){
  assert.throws(()=>previewPricing({establishments:[{reference:'a',modules}]}));
 }
 assert.throws(()=>previewPricing({establishments:[{reference:'a',packageKey:'completo'},{reference:'a',packageKey:'completo'}]}));
});
test('deduplicates module selection and ignores supplied totals',()=>{
 const q=previewPricing({establishments:[{reference:'a',modules:['cardapio','cardapio','reservas'],totalCents:1}]});
 assert.equal(q.totalCents,60000);
});
