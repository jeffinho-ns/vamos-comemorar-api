const test = require('node:test');
const assert = require('node:assert/strict');
const { downloadMedia, WhatsAppApiError } = require('../../services/whatsappService');
const { handleInboundMedia } = require('../../services/whatsappInboundMediaService');

test('downloadMedia classifica erro Meta 131052 como mediaUnavailable sem retry', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 400,
      async text() {
        return JSON.stringify({
          error: {
            message: 'Media download error',
            type: 'OAuthException',
            code: 131052,
          },
        });
      },
    };
  };

  await assert.rejects(
    () =>
      downloadMedia('media-131052', {
        accessToken: 'test-token',
        fetchImpl: mockFetch,
        maxRetries: 2,
        retryDelayMs: 0,
      }),
    (err) => {
      assert.ok(err instanceof WhatsAppApiError);
      assert.equal(err.code, 131052);
      assert.equal(err.mediaUnavailable, true);
      return true;
    },
  );
  assert.equal(calls, 1, 'não deve retentar erro permanente 131052');
});

test('downloadMedia faz retry em falha 503 transitória e conclui download', async () => {
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 503,
        async text() {
          return 'Service Unavailable';
        },
      };
    }
    if (String(url).includes('graph.facebook.com')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { url: 'https://lookaside.fbsbx.com/media-bin', mime_type: 'image/jpeg' };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      async arrayBuffer() {
        return new Uint8Array([1, 2, 3, 4]).buffer;
      },
    };
  };

  const result = await downloadMedia('media-ok', {
    accessToken: 'test-token',
    fetchImpl: mockFetch,
    maxRetries: 2,
    retryDelayMs: 0,
  });
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(result.buffer.length, 4);
  assert.equal(calls, 3);
});

test('handleInboundMedia não interrompe fluxo quando downloadMedia falha com 131052', async () => {
  const inserted = [];
  let contactUpserted = false;
  const fakeInbox = {
    async upsertConversation() {
      return { id: 42, establishment_id: 7 };
    },
    async insertMessage(_pool, msg) {
      inserted.push(msg);
      return { id: 99, ...msg };
    },
    async upsertContact() {
      contactUpserted = true;
    },
  };

  const saved = await handleInboundMedia(
    {},
    null,
    {
      waId: '5511999999999',
      payload: {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ profile: { name: 'Cliente Teste' } }],
                },
              },
            ],
          },
        ],
      },
      media: {
        kind: 'image',
        mediaId: 'media-131052',
        mimeType: 'image/jpeg',
        caption: 'Segue o comprovante',
      },
      deps: {
        inbox: fakeInbox,
        async downloadMedia() {
          const err = new WhatsAppApiError('Media download error', { status: 400, code: 131052 });
          err.mediaUnavailable = true;
          throw err;
        },
        cloudinaryService: {
          async uploadFile() {
            throw new Error('não deveria fazer upload');
          },
        },
      },
    },
  );

  assert.equal(saved.id, 99);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].body, 'Segue o comprovante');
  assert.equal(inserted[0].mediaUrl, null);
  assert.equal(inserted[0].messageType, 'text');
  assert.equal(contactUpserted, true);
});
