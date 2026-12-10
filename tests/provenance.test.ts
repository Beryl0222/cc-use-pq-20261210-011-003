import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReplyParser } from '../src/reply/markup.js';
import { canonical, sha256 } from '../src/common/value.js';
import { AnswerOrigins, locateClaim } from '../src/review/traceback.js';
import { makePacket, verifyPacket, selectPacket } from '../src/review/handoff.js';
import { compareDrafts } from '../src/review/compare.js';
import {
  capture, catalog, draft, fullReview, hasCode, inspect, numbered, openEvent,
  type RecordInput, validText,
} from './support.js';

const pod = '📌'; // four UTF-8 bytes: f0 9f 93 8c

function throwOf(run: () => unknown, code: string) {
  try { run(); } catch (error) {
    if (error instanceof Error && 'code' in error && (error as {code?:string}).code === code) return error as Error & {records?: {part:number}[]};
    throw error;
  }
  assert.fail('expected ' + code);
}

function rawDraft(parts: readonly Uint8Array[], revision = 1, author = 'assistant'): RecordInput[] {
  const records: RecordInput[] = [{type:'begin',revision,author}];
  for (const [index,part] of parts.entries()) {
    records.push({type:'append',revision,part:index+1,encoding:'bytes',bytes:Buffer.from(part).toString('base64')});
  }
  records.push({type:'seal',revision});
  return records;
}

test('a raw-byte fragment may stop inside a character and a later raw fragment completes it', () => {
  const reply = Buffer.from('rule|先核对' + pod + '\n','utf8');
  const cut = Buffer.byteLength('rule|先核对') + 2;
  const split = new ReplyParser();
  split.appendBytes(reply.subarray(0,cut));
  assert.equal(split.progress().state,'body');
  assert.equal(split.progress().bytes,cut);
  split.appendBytes(reply.subarray(cut));
  const whole = new ReplyParser();
  whole.appendBytes(reply);
  const splitClaims = split.finish();
  assert.deepEqual(splitClaims,whole.finish());
});

test('mixed text and byte fragments decode to the same claims as an all-text capture', () => {
  const reply = Buffer.from('rule|先核对' + pod + '{intake@1:0..6}\nask|能否补日期？\n','utf8');
  const prefix = Buffer.byteLength('rule|先核对');
  const parser = new ReplyParser();
  parser.append('rule|先核对',{part:1,seq:1,encoding:'text',frameStart:0,frameEnd:1});
  parser.appendBytes(reply.subarray(prefix,prefix + 2),{part:2,seq:2,encoding:'bytes',frameStart:1,frameEnd:2});
  parser.appendBytes(reply.subarray(prefix + 2),{part:3,seq:3,encoding:'bytes',frameStart:2,frameEnd:3});
  const claims = parser.finish();
  assert.deepEqual(claims.map(claim => claim.text),['先核对' + pod,'能否补日期？']);
  assert.deepEqual(claims[0]!.citations.map(ref => [ref.from,ref.until]),[[0,6]]);
});

test('a complete text fragment cannot supply the rest of a character opened by raw bytes', () => {
  const reply = Buffer.from('rule|先核对' + pod + '\n','utf8');
  const prefix = Buffer.byteLength('rule|先核对');
  const parser = new ReplyParser();
  parser.appendBytes(reply.subarray(0,prefix + 2));
  assert.throws(() => parser.append('X'),hasCode('fragment-boundary'));
  parser.appendBytes(reply.subarray(prefix + 2));
  assert.deepEqual(parser.finish().map(claim => claim.text),['先核对' + pod]);
});

test('sealing refuses an unfinished or unexplained byte run and names the source records', () => {
  const incomplete = new ReplyParser();
  incomplete.appendBytes(Buffer.from('rule|先核对','utf8'));
  incomplete.appendBytes(Buffer.from([0xf0,0x9f]));
  const error = throwOf(() => incomplete.finish(),'incomplete-character');
  assert.deepEqual(error.records?.map(record => record.part),[2]);
  assert.equal(incomplete.progress().bytes,Buffer.byteLength('rule|先核对') + 2);
  for (const bad of [[0x80],[0xff],[0xe0,0x80]]) {
    const parser = new ReplyParser();
    parser.appendBytes(new Uint8Array(bad));
    assert.throws(() => parser.finish(),hasCode('unexpected-bytes'));
  }
  const stray = new ReplyParser();
  stray.appendBytes(Buffer.from('rule|先核对','utf8'));
  stray.appendBytes(Buffer.from([0xf0,0x9f,0x93]));
  const strayError = throwOf(() => stray.finish(),'incomplete-character');
  assert.deepEqual(strayError.records?.map(record => record.part),[2]);
});

test('a raw draft keeps the same claims under any physical read width', () => {
  const reply = 'rule|需先核对来件日{intake@1:0..6}\ncontext|已有来件记录{receipt@1:0..9}\nask|能否补充邮寄日期？\n';
  const log = [openEvent(),...rawDraft([Buffer.from(reply,'utf8')])];
  const reviewed = [...log,...fullReview(log)];
  const wire = capture(numbered(reviewed));
  const wide = inspect(wire,wire.length);
  const tiny = inspect(wire,1);
  assert.deepEqual(tiny.drafts[0]!.claims,wide.drafts[0]!.claims);
  assert.equal(tiny.drafts[0]!.state,'sealed');
  assert.equal(tiny.drafts[0]!.fragments[0]!.encoding,'bytes');
});

test('a cross-fragment character and its neighbour expose which records supplied each part', () => {
  const reply = Buffer.from('rule|先核对' + pod + '{intake@1:0..6}\n','utf8');
  const prefix = Buffer.byteLength('rule|先核对');
  const log = [openEvent(),...rawDraft([
    reply.subarray(0,prefix),reply.subarray(prefix,prefix + 2),reply.subarray(prefix + 2),
  ])];
  const report = inspect(capture(numbered(log)));
  const origin = locateClaim(report,1,1);
  const character = origin.characters.find(entry => entry.text === pod)!;
  assert.deepEqual(character.wire.map(wire => [wire.part,wire.encoding]),
    [[2,'bytes'],[3,'bytes']]);
  assert.deepEqual(character.wire.map(wire => wire.fragment),
    [{start:0,end:2},{start:0,end:2}]);
  const citation = origin.citations[0]!;
  assert.equal(citation.wire.length,1);
  assert.equal(citation.wire[0]!.part,3);
  assert.deepEqual(origin.fragments.map(fragment => [fragment.part,fragment.encoding]),
    [[1,'bytes'],[2,'bytes'],[3,'bytes']]);
});

test('same displayed text with different original fragmentation stays distinguishable', () => {
  const body = 'rule|同样说法{intake@1:0..3}\nask|请补日期？\n';
  const cut = Buffer.byteLength('rule|同样说法');
  const first = [openEvent(),...rawDraft([Buffer.from(body,'utf8')])];
  const log1 = [...first,...fullReview(first)];
  const second = [...log1,...rawDraft([
    Buffer.from(body,'utf8').subarray(0,cut),Buffer.from(body,'utf8').subarray(cut),
  ],2)];
  const log = [...second,...fullReview(second,2)];
  const report = inspect(capture(numbered(log)));
  const difference = compareDrafts(report,1,2);
  const rule = difference.claims.find(entry => entry.topic === 'rule')!;
  assert.equal(rule.relation,'same-text');
  assert.equal(rule.fragmentationChanged,true);
  assert.equal(rule.evidenceChanged,false);
});

test('packets still verify historical text fragments while new packets carry record provenance', () => {
  const log = [openEvent(),...draft(validText,1,validText.indexOf('@')+1)];
  const reviewed = [...log,...fullReview(log)];
  const report = inspect(capture(numbered(reviewed)));
  const issued = makePacket(report,catalog().digest);
  assert.equal(issued.format,'review-packet/2');
  const first = issued.claims[0]!;
  assert.ok('fragments' in first);
  if ('fragments' in first) {
    assert.deepEqual(first.fragments.map(fragment => [fragment.part,fragment.encoding]),[[1,'text'],[2,'text']]);
    assert.deepEqual(first.fragments.map(fragment => fragment.fragment),
      first.answerFrames.map(origin => origin.fragment));
    assert.deepEqual(first.fragments.map(fragment => fragment.text),
      ['rule|需先核对来件日{intake@','1:0..6}\n']);
  }
  assert.deepEqual(verifyPacket(inspect(capture(numbered(reviewed)),1),catalog().digest,issued),issued);
  assert.equal(selectPacket(issued).format,'review-packet/2');
});

test('historical packets remain verifiable and are not rewritten as the provenance format', () => {
  const log = [openEvent(),...draft()];
  const reviewed = [...log,...fullReview(log)];
  const report = inspect(capture(numbered(reviewed)));
  const modern = makePacket(report,catalog().digest);
  const {packetSha256: _hash, format: _format, ...body} = structuredClone(modern);
  // Rebuild the historical shape: no per-claim provenance, and answer frames
  // that record only the ordinal and the ranges.
  const history = JSON.parse(JSON.stringify(body)) as Record<string,unknown> & {claims: Record<string,unknown>[]};
  history.format = 'review-packet/1';
  history.claims = history.claims.map(({answer:_answer,fragments:_fragments,citations:_citations,...claim}) => ({
    ...claim,
    answerFrames:(claim.answerFrames as Record<string,unknown>[]).map(({seq:_seq,encoding:_encoding,...frame}) => frame),
  }));
  const legacy = {...history,packetSha256:sha256(canonical(history))};
  assert.equal(selectPacket(legacy).format,'review-packet/1');
  assert.deepEqual(verifyPacket(report,catalog().digest,legacy),legacy);
});

test('mixed text and raw fragments share one draft through the journal', () => {
  const reply = 'rule|先核对' + pod + '{intake@1:0..6}\n';
  const wire = Buffer.from(reply,'utf8');
  const prefix = Buffer.byteLength('rule|先核对');
  const records: RecordInput[] = [
    openEvent(),
    {type:'begin',revision:1,author:'assistant'},
    {type:'append',revision:1,part:1,encoding:'text',body:'rule|先核对'},
    {type:'append',revision:1,part:2,encoding:'bytes',bytes:Buffer.from(wire.subarray(prefix,prefix + 2)).toString('base64')},
    {type:'append',revision:1,part:3,encoding:'bytes',bytes:Buffer.from(wire.subarray(prefix + 2)).toString('base64')},
    {type:'seal',revision:1},
  ];
  const reviewed = [...records,...fullReview(records)];
  const report = inspect(capture(numbered(reviewed)));
  const draft = report.drafts[0]!;
  assert.deepEqual(draft.fragments.map(span => span.encoding),['text','bytes','bytes']);
  assert.equal(draft.claims[0]!.claim.text,'先核对' + pod);
  const origin = locateClaim(report,1,1);
  const character = origin.characters.find(entry => entry.text === pod)!;
  assert.deepEqual(character.wire.map(entry => entry.part),[2,3]);
  // The reference after the character belongs to a single later record.
  assert.deepEqual(origin.citations[0]!.wire.map(entry => entry.part),[3]);
});

test('an unresolved scalar prefix refuses a replacement-character text tail instead of faking a quote', () => {
  const reply = Buffer.from('rule|先核对' + pod + '{intake@1:0..6}\n','utf8');
  const prefix = Buffer.byteLength('rule|先核对');
  const parser = new ReplyParser();
  // The raw record stops three bytes into the emoji; only the last byte is
  // missing.  A trailing U+FFFD in a text record must not pass for it.
  parser.appendBytes(reply.subarray(0,prefix + 3));
  assert.throws(() => parser.append('�'),hasCode('fragment-boundary'));
  parser.appendBytes(reply.subarray(prefix + 3));
  const claim = parser.finish()[0]!;
  assert.equal(claim.text,'先核对' + pod);
  assert.deepEqual(claim.citations.map(ref => [ref.from,ref.until]),[[0,6]]);
});
