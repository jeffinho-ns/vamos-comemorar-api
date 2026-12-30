'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCommodities,
  sanitizePlaceMediaRef,
  resolvePlaceMedia,
} = require('../../services/placesMediaPayload');

test('parseCommodities aceita array JSON do frontend e string multipart', () => {
  assert.deepEqual(parseCommodities([{ name: 'Mesas', enabled: true }]), [{ name: 'Mesas', enabled: true }]);
  assert.deepEqual(parseCommodities('[{"name":"Pet Friendly"}]'), [{ name: 'Pet Friendly' }]);
  assert.deepEqual(parseCommodities(null), []);
});

test('sanitizePlaceMediaRef aceita storage_path e proxy público', () => {
  assert.equal(sanitizePlaceMediaRef('places/logo/nova.webp'), 'places/logo/nova.webp');
  assert.equal(
    sanitizePlaceMediaRef('https://api.example.test/public/images/places%2Fphotos%2Fa.webp'),
    'places/photos/a.webp',
  );
});

test('sanitizePlaceMediaRef recusa traversal e pasta privada', () => {
  assert.equal(sanitizePlaceMediaRef('../users/profile/secret.webp'), null);
  assert.equal(sanitizePlaceMediaRef('users/profile/a.webp'), null);
  assert.equal(sanitizePlaceMediaRef('operational-details/x.webp'), null);
});

test('resolvePlaceMedia lê JSON do catálogo e arquivos multipart', () => {
  const json = resolvePlaceMedia({
    body: {
      logo: 'places/logo/a.webp',
      photos: ['places/photos/b.webp'],
      commodities: [{ name: 'Mesas' }],
    },
  });
  assert.equal(json.logo, 'places/logo/a.webp');
  assert.equal(json.photos[0].url, 'places/photos/b.webp');

  const multipart = resolvePlaceMedia({
    files: {
      logo: [{ filename: '123.webp' }],
      photos: [{ filename: '456.webp' }],
    },
    body: { commodities: '[]' },
  });
  assert.equal(multipart.logo, '123.webp');
  assert.equal(multipart.photos[0].photo, '456.webp');
});
