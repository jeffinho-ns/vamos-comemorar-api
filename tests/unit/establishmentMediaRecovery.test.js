'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, array, plan } = require('../../scripts/saas/recover_establishment_media');
const bucket = 'staging.example';
const origin = 'https://staging.example.com';
const object = 'cardapio/items/a.webp';
const houses = [{id:101,organization_id:1,name:'Casa A',legacy_bar_id:15,legacy_place_id:10},{id:202,organization_id:2,name:'Casa B',legacy_bar_id:20,legacy_place_id:30}];
const ref = (id, value=object, kind='bar') => ({legacy_id:id,value,kind,source:'test',source_id:1});
test('normalizes exact storage paths and trusted URLs',()=>{
  assert.equal(normalize(object,bucket,origin),object);
  assert.equal(normalize('https://firebasestorage.googleapis.com/v0/b/'+bucket+'/o/'+encodeURIComponent(object)+'?alt=media&token=x',bucket,origin),object);
  assert.equal(normalize(origin+'/public/images/'+encodeURIComponent(object),bucket,origin),object);
  assert.equal(normalize('gs://'+bucket+'/'+object,bucket,origin),object);
});
test('rejects foreign bucket, external URLs, basename and traversal',()=>{
  for(const s of ['https://res.cloudinary.com/x/a.webp','https://foreign.example/public/images/'+object,'a.webp','cardapio/../a.webp','gs://other/'+object]) assert.equal(normalize(s,bucket,origin),null);
});
test('handles serialized arrays without throwing',()=>{
  assert.deepEqual(array('["a"]'),['a']); assert.equal(array('{broken'),null);
});
test('deduplicates references and reports every house',()=>{
  const r=plan(houses,[ref(15),ref(15)],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,1); assert.equal(r.summary.length,2); assert.equal(r.summary[1].ready,0);
});
test('existing asset is not inserted again',()=>{
  const r=plan(houses,[ref(15)],new Set([object]),[{establishment_id:101,storage_path:object}],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.summary[0].existing,1);
});
test('cross-organization references remain pending',()=>{
  const r=plan(houses,[ref(15),ref(20)],new Set([object]),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending.length,2);
});
test('missing object and event source remain pending',()=>{
  const r=plan(houses,[ref(15),ref(10,object,'operational')],new Set(),[],bucket,origin);
  assert.equal(r.ready.length,0); assert.equal(r.pending.length,2);
});
