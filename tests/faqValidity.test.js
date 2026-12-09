'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {normalizeValidity, isFaqApplicable} = require('../services/agent/faqValidity');
const december = {validity_type:'period',valid_from:'2026-12-01',valid_until:'2026-12-31',weekdays:[6],is_active:true};
test('legacy and permanent remain available without date',()=>{
 assert.equal(isFaqApplicable({is_active:true},null),true);
 assert.equal(isFaqApplicable({validity_type:'permanent'},null),true);
 assert.equal(isFaqApplicable({is_active:false},null),false);
});
test('period and weekday must both match',()=>{
 assert.equal(isFaqApplicable(december,'2026-12-12'),true);
 assert.equal(isFaqApplicable(december,'2026-12-16'),false);
 assert.equal(isFaqApplicable(december,'2027-01-09'),false);
 assert.equal(isFaqApplicable(december,null),false);
});
test('specific date and inclusive period boundaries',()=>{
 const r=normalizeValidity({validity_type:'specific',valid_from:'2026-12-31'});
 assert.equal(isFaqApplicable(r,'2026-12-31'),true);
 assert.equal(isFaqApplicable(r,'2027-01-01'),false);
});
test('overnight belongs to starting weekday',()=>{
 const r={...december,start_time:'22:00',end_time:'04:00'};
 assert.equal(isFaqApplicable(r,'2026-12-12','22:00'),true);
 assert.equal(isFaqApplicable(r,'2026-12-13','03:59'),true);
 assert.equal(isFaqApplicable(r,'2026-12-13','04:00'),false);
 assert.equal(isFaqApplicable(r,'2026-12-12','21:59'),false);
});
test('invalid dates, days, priorities and times are rejected',()=>{
 for(const input of [{valid_from:'2026-02-30'},{weekdays:[7]},{priority:2},{start_time:'25:00',end_time:'04:00'},{start_time:'22:00'},{start_time:'22:00',end_time:'22:00'},{validity_type:'recurring'},{validity_type:'period',valid_from:'2026-12-31',valid_until:'2026-12-01'}]) assert.throws(()=>normalizeValidity(input));
});
