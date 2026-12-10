import { base64Field, date, exact, fail, hashField, integer, key, list, object, oneOf, text, unique } from '../common/value.js';

export const DRAFT_LIMIT = 64;
export const EVENT_LIMIT = 16_384;
export const PART_LIMIT = 2048;
export const FRAGMENT_LIMIT = 8_192;

export const TOPIC_KINDS = ['policy', 'fact', 'question'] as const;
export type TopicKind = typeof TOPIC_KINDS[number];

export interface Topic {
  name: string;
  basis: TopicKind;
}

export type Verdict = 'accept' | 'return';

type AppendText = {type: 'append'; seq: number; revision: number; part: number; encoding: 'text'; body: string};
type AppendBytes = {type: 'append'; seq: number; revision: number; part: number; encoding: 'bytes'; bytes: string};

type Data =
  | {type: 'open'; caseKey: string; asOf: string; topics: Topic[]}
  | {type: 'begin'; revision: number; author: string}
  | Omit<AppendText,'seq'>
  | Omit<AppendBytes,'seq'>
  | {type: 'seal'; revision: number}
  | {type: 'review'; revision: number; clause: number; claimDigest: string; reviewer: string; verdict: Verdict; note: string}
  | {type: 'abandon'; revision: number; reason: string}
  | {type: 'close'; reason: string};

export type JournalEvent = Data & {seq: number};
type EventType = Data['type'];
const EVENT_FIELDS: Record<EventType, string[]> = {
  open: ['caseKey', 'asOf', 'topics'],
  begin: ['revision', 'author'],
  append: ['revision', 'part', 'body'],
  seal: ['revision'],
  review: ['revision', 'clause', 'claimDigest', 'reviewer', 'verdict', 'note'],
  abandon: ['revision', 'reason'],
  close: ['reason'],
};
const TYPES = Object.keys(EVENT_FIELDS) as EventType[];

function topic(value: unknown): Topic {
  const row = object(value, 'topic');
  exact(row, ['name','basis'], 'topic');
  return {name: key(row.name, 'topic name'), basis: oneOf(row.basis, TOPIC_KINDS, 'topic basis')};
}

/**
 * Accepts the historical text form and the raw-byte form of a fragment.
 * Raw bytes are carried as canonical base64, either under `bytes` (with
 * `encoding: "bytes"`) or under `raw` (with `encoding: "raw"`).
 */
function appendOf(row: Record<string, unknown>, seq: number): AppendText | AppendBytes {
  const revision = integer(row.revision, 1, DRAFT_LIMIT, 'draft revision');
  const part = integer(row.part, 1, PART_LIMIT, 'fragment ordinal');
  if (row.encoding === 'bytes' || row.encoding === 'raw') {
    const field = row.encoding === 'bytes' ? 'bytes' : 'raw';
    exact(row, ['seq','type','revision','part','encoding',field], 'append');
    return {type:'append', seq, revision, part, encoding:'bytes',
      bytes:base64Field(row[field], FRAGMENT_LIMIT, 'answer fragment bytes')};
  }
  if (row.encoding !== undefined && row.encoding !== 'text') {
    fail('choice', 'fragment encoding has an unsupported value');
  }
  const keys = ['seq','type','revision','part',...(row.encoding === 'text' ? ['encoding'] : []),'body'];
  exact(row, keys, 'append');
  return {type:'append', seq, revision, part, encoding:'text',
    body:text(row.body, FRAGMENT_LIMIT, 'answer fragment')};
}

export function eventOf(value: unknown): JournalEvent {
  const row = object(value, 'journal event');
  const type = oneOf(row.type, TYPES, 'event type');
  const seq = integer(row.seq, 1, EVENT_LIMIT, 'event sequence');
  if (type === 'append') return appendOf(row, seq);
  exact(row, ['seq','type',...EVENT_FIELDS[type]], type);
  if (type === 'open') {
    const topics = list(row.topics, 32, 'topics', topic);
    integer(topics.length, 1, 32, 'topic count');
    unique(topics.map(entry => entry.name), 'topic names');
    return {type, seq, caseKey: key(row.caseKey,'case key'), asOf: date(row.asOf,'case date'), topics};
  }
  if (type === 'close') return {type, seq, reason: text(row.reason, 512, 'close reason')};
  const revision = integer(row.revision, 1, DRAFT_LIMIT, 'draft revision');
  if (type === 'begin') return {type, seq, revision, author: key(row.author,'draft author')};
  if (type === 'seal') return {type, seq, revision};
  if (type === 'abandon') return {type, seq, revision, reason: text(row.reason, 512,'abandon reason')};
  return {type, seq, revision,
    clause: integer(row.clause, 1, 256, 'clause ordinal'),
    claimDigest: hashField(row.claimDigest, 'reviewed claim digest'),
    reviewer: key(row.reviewer,'reviewer'),
    verdict: oneOf(row.verdict, ['accept','return'] as const, 'review verdict'),
    note: text(row.note, 2048,'review note')};
}
