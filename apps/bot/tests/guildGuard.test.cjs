const assert = require('node:assert/strict');
const test = require('node:test');
const { isAuthorizedBotAdd } = require('../src/utils/guildGuard');

function fakeGuild({ ownerId = '999', entries = [], auditError = null } = {}) {
  return {
    id: 'guild-1',
    name: 'Test Server',
    ownerId,
    async fetchAuditLogs() {
      if (auditError) throw auditError;
      return {
        entries: {
          values() {
            return entries.values();
          },
        },
      };
    },
  };
}

test('allows guild add when inviter is in ADMIN_DISCORD_IDS', async () => {
  const guild = fakeGuild({
    ownerId: '222',
    entries: [{ targetId: 'bot-1', executorId: '664074849626357761' }],
  });
  const verdict = await isAuthorizedBotAdd(guild, 'bot-1', ['664074849626357761'], 0);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.reason, 'authorized_inviter');
});

test('rejects guild add when inviter is not in ADMIN_DISCORD_IDS', async () => {
  const guild = fakeGuild({
    ownerId: '664074849626357761',
    entries: [{ targetId: 'bot-1', executorId: '778871320816910336' }],
  });
  const verdict = await isAuthorizedBotAdd(guild, 'bot-1', ['664074849626357761'], 0);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'unauthorized_inviter');
});

test('rejects guild add when audit logs are unavailable and owner is not admin', async () => {
  const guild = fakeGuild({
    ownerId: '778871320816910336',
    auditError: new Error('Missing Permissions'),
  });
  const verdict = await isAuthorizedBotAdd(guild, 'bot-1', ['664074849626357761'], 0);
  assert.equal(verdict.allowed, false);
});

test('allows guild add when ADMIN_DISCORD_IDS is empty', async () => {
  const guild = fakeGuild({ ownerId: '778871320816910336', entries: [] });
  const verdict = await isAuthorizedBotAdd(guild, 'bot-1', [], 0);
  assert.equal(verdict.allowed, true);
});
