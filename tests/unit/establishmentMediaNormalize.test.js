'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyMediaReference,
  normalizeMediaReference,
  parseMediaArray,
  findVariantGroups,
} = require('../../services/establishmentMediaNormalize');

const bucket = 'staging.example';
const origin = 'https://staging.example.com';
const object = 'cardapio/items/a.webp';

test('normaliza path, URL Firebase, proxy e gs', () => {
  assert.equal(normalizeMediaReference(object, bucket, origin), object);
  assert.equal(
    normalizeMediaReference(
      'https://firebasestorage.googleapis.com/v0/b/' + bucket + '/o/' + encodeURIComponent(object) + '?alt=media&token=x',
      bucket,
      origin
    ),
    object
  );
  assert.equal(normalizeMediaReference(origin + '/public/images/' + encodeURIComponent(object), bucket, origin), object);
  assert.equal(normalizeMediaReference('gs://' + bucket + '/' + object, bucket, origin), object);
});

test('externas, FTP, Cloudinary e basename vao para revisao', () => {
  assert.equal(classifyMediaReference('https://res.cloudinary.com/x/a.webp', bucket, origin).kind, 'external');
  assert.equal(classifyMediaReference('ftp://cdn.example/a.webp', bucket, origin).reason, 'ftp');
  assert.equal(classifyMediaReference('https://cdn.example/a.webp', bucket, origin).kind, 'external');
  assert.equal(classifyMediaReference('a.webp', bucket, origin).reason, 'basename_only');
  assert.equal(normalizeMediaReference('cardapio/../a.webp', bucket, origin), null);
  assert.equal(normalizeMediaReference('gs://other/' + object, bucket, origin), null);
});

test('JSON serializado e nativo', () => {
  assert.deepEqual(parseMediaArray('["a"]'), ['a']);
  assert.deepEqual(parseMediaArray(['a']), ['a']);
  assert.equal(parseMediaArray('{broken'), null);
});

test('variantes usam o path completo, nao so o basename', () => {
  const groups = findVariantGroups([
    'cardapio/items/a.webp',
    'cardapio/items/a_thumb.webp',
    'places/logo/a.webp',
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].members, ['cardapio/items/a.webp', 'cardapio/items/a_thumb.webp']);
});
