import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Collection} from 'discord.js';
import {createWipeBoard, nextWipe, wipeProgress, wipeBoardPayload} from '../src/wipe-board.js';

const friday = Date.parse('2026-12-18T17:00:00+03:00');
const week = 7 * 86400000;
const card = now => wipeBoardPayload(123, now).components[0].toJSON().components[1].content;

test('Friday at 17:00 Moscow starts the next cycle', () => {
  assert.equal(nextWipe(friday - 1), friday);
  assert.match(card(friday - 1), /1 мин\./);
  assert.equal(nextWipe(friday), friday + week);
  assert.equal(wipeProgress(friday), 0);
  assert.equal(wipeProgress(friday + week / 2), 0.5);
  assert.match(card(friday), /25 декабря.*17:00 МСК\*\*\n.*7 дн\./);
  assert.match(card(friday + 60000), /6 дн\. 23 ч\. 59 мин\./);
});

test('restart without state edits the old announcement and replaces its bar', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wipe-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  process.env.WIPE_STATE_PATH = join(dir, 'state.json');
  delete process.env.WIPE_CHANNEL_ID;
  delete process.env.DISCORD_GUILD_ID;
  t.mock.timers.enable({apis:['Date'], now:friday - 60000});
  const edits = [];
  const message = {
    id:'42', channelId:'1', author:{id:'bot'},
    attachments:[{id:'7', name:'friday-x2-banner.webp'}],
    async edit(payload) { edits.push(payload); return this; },
  };
  const channel = {name:'⏰・Wipe', isSendable:()=>true, messages:{
    fetchPins:async()=>({items:[]}), fetch:async()=>[message],
  }};
  const guild = {channels:{cache:new Collection([['1',channel]])}};
  const board = createWipeBoard({user:message.author, guilds:{cache:new Collection([['2',guild]])}},123);
  await board.refresh();
  await board.refresh();
  assert.equal(edits.length,1);
  t.mock.timers.tick(60000);
  await board.refresh();
  assert.equal(edits.length,2);
  assert.deepEqual(edits[1].attachments,[{id:'7'}]);
  assert.ok(!edits[0].files[0].attachment.equals(edits[1].files[0].attachment));
});
