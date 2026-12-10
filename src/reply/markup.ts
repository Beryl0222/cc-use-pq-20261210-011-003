import { canonical, fail, sha256 } from '../common/value.js';
import type { FragmentRecord } from '../common/value.js';

export const DRAFT_BYTE_LIMIT = 256 * 1024;
const LINE_BYTE_LIMIT = 8192;
const TEXT_BYTE_LIMIT = 6144;
const LABEL_LIMIT = 64;
const MARKER_LIMIT = 170;
const CLAUSE_LIMIT = 256;
const REFERENCES_LIMIT = 12;

export interface Citation {
  source: string;
  edition: number;
  from: number;
  until: number;
  markerStart: number;
  markerEnd: number;
}

export interface Clause {
  ordinal: number;
  topic: string;
  text: string;
  start: number;
  end: number;
  citations: Citation[];
  digest: string;
}

interface ClauseInput {
  ordinal: number;
  topic: string;
  text: string;
  start: number;
  end: number;
  citations: Citation[];
}

export function clauseDigest(input: ClauseInput): string {
  return sha256(canonical(input));
}

type Mode = 'topic' | 'body' | 'escape' | 'marker';
export interface ParserProgress {
  state: Mode;
  bytes: number;
  clauses: number;
  lineStart: number;
}

type ScalarState =
  | {kind: 'none'}
  | {kind: 'ready'; width: number; character: string}
  | {kind: 'incomplete'}
  | {kind: 'invalid'; at: number};

/**
 * Inspects a UTF-8 scalar at a stream position.  A valid but unfinished scalar
 * is distinct from bytes that can never form one, so an open scalar can wait
 * for a later raw-byte fragment while unexplained bytes are refused.
 */
function nextScalar(bytes: readonly number[], start: number): ScalarState {
  const lead = bytes[start];
  if (lead === undefined) return {kind:'none'};
  if (lead <= 0x7f) return {kind:'ready', width:1, character:Buffer.from([lead]).toString('utf8')};
  if (lead <= 0xbf) return {kind:'invalid', at:start};

  let width: number;
  let second: readonly [number, number] | null = null;
  if (lead >= 0xc2 && lead <= 0xdf) {
    width = 2;
    second = [0x80,0xbf];
  } else if (lead >= 0xe0 && lead <= 0xef) {
    width = 3;
    second = lead === 0xe0 ? [0xa0,0xbf] : lead === 0xed ? [0x80,0x9f] : [0x80,0xbf];
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    width = 4;
    second = lead === 0xf0 ? [0x90,0xbf] : lead === 0xf4 ? [0x80,0x8f] : [0x80,0xbf];
  } else {
    return {kind:'invalid', at:start};
  }

  const checks = Math.min(bytes.length - start, width);
  for (let index = 1; index < checks; index++) {
    const byte = bytes[start + index]!;
    if (index === 1 && second) {
      if (byte < second[0] || byte > second[1]) return {kind:'invalid', at:start + index};
    } else if (byte < 0x80 || byte > 0xbf) {
      return {kind:'invalid', at:start + index};
    }
  }
  if (bytes.length - start < width) return {kind:'incomplete'};
  return {kind:'ready', width, character:Buffer.from(bytes.slice(start, start + width)).toString('utf8')};
}

function scalarsComplete(bytes: readonly number[]): boolean {
  for (let at = 0; at < bytes.length;) {
    const state = nextScalar(bytes, at);
    if (state.kind !== 'ready') return false;
    at += state.width;
  }
  return true;
}

function parseMarker(marker: string, markerStart: number, markerEnd: number): Citation {
  const parts = /^([a-z][a-z0-9_-]{0,63})@([1-9][0-9]{0,7}):(0|[1-9][0-9]{0,7})\.\.([1-9][0-9]{0,7})$/.exec(marker);
  if (!parts) fail('citation-syntax', 'bad source reference syntax', markerStart);
  const [, source, edition, from, until] = parts;
  if (Number(until) <= Number(from)) fail('citation-range', 'a reference range must be nonempty', markerStart);
  return {source: source!, edition: Number(edition), from: Number(from), until: Number(until), markerStart, markerEnd};
}

function dedupe(records: readonly FragmentRecord[]): FragmentRecord[] {
  const seen = new Set<string>();
  const out: FragmentRecord[] = [];
  for (const record of records) {
    const id = record.part + ':' + record.frameStart + ':' + record.frameEnd;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({...record});
  }
  return out;
}

export class ReplyParser {
  private mode: Mode = 'topic';
  private byTopic = '';
  private visible = '';
  private visibleBytes = 0;
  private marker = '';
  private markerStart = 0;
  private refs: Citation[] = [];
  private byteOffset = 0;
  private lineStart = 0;
  private readonly completed: Clause[] = [];
  private ended = false;
  private pending: number[] = [];
  private pendingOwners: FragmentRecord[] = [];
  private fallbackPart = 0;
  private stream = '';

  /**
   * Appends a historical text fragment.  Such a record must contain only
   * complete Unicode scalars, and it may not resume a scalar left open by an
   * earlier raw-byte fragment.
   */
  append(fragment: string, origin?: FragmentRecord): void {
    this.requireWritable();
    for (const character of fragment) {
      if (character.length === 1 && /[\ud800-\udfff]/.test(character)) {
        fail('clause-character', 'a claim contains an invalid scalar, CR or NUL',
          this.byteOffset + this.pending.length, origin ? [origin] : undefined);
      }
    }
    const bytes = Array.from(Buffer.from(fragment,'utf8'));
    const record = origin ?? this.syntheticRecord('text', bytes.length);
    if (this.pending.length) {
      const state = nextScalar(this.pending, 0);
      if (state.kind === 'invalid') {
        fail('unexpected-bytes', 'raw bytes cannot be interpreted as a Unicode character',
          this.byteOffset + state.at, dedupe([...this.pendingOwners,record]));
      }
      fail('fragment-boundary', 'a complete text fragment cannot supply the rest of a character opened by raw bytes',
        this.byteOffset, dedupe([...this.pendingOwners,record]));
    }
    if (!scalarsComplete(bytes)) {
      fail('clause-character', 'a text fragment must contain complete Unicode characters',
        this.byteOffset, [record]);
    }
    this.reserve(bytes.length, record);
    this.receive(bytes, record);
  }

  /**
   * Appends a fragment captured as raw bytes.  It may stop in the middle of a
   * UTF-8 scalar; the remaining bytes must arrive in a later raw-byte
   * fragment and are verified when the draft is sealed.
   */
  appendBytes(fragment: Uint8Array, origin?: FragmentRecord): void {
    this.requireWritable();
    const bytes = Array.from(fragment);
    const record = origin ?? this.syntheticRecord('bytes', bytes.length);
    this.reserve(bytes.length, record);
    this.receive(bytes, record);
  }

  progress(): ParserProgress {
    return {
      state:this.mode, bytes:this.byteOffset + this.pending.length,
      clauses:this.completed.length, lineStart:this.lineStart,
    };
  }

  /** The decoded reply stream, including syntax characters and references. */
  reply(): string {
    return this.stream;
  }

  finish(): Clause[] {
    if (this.ended) fail('draft-ended', 'the reply already ended');
    if (this.pending.length) {
      const state = nextScalar(this.pending, 0);
      const invalid = state.kind === 'invalid';
      fail(invalid ? 'unexpected-bytes' : 'incomplete-character',
        invalid
          ? 'raw bytes cannot be interpreted as a Unicode character'
          : 'a raw-byte fragment ends inside a Unicode character',
        this.byteOffset + (invalid ? state.at : 0),
        dedupe(this.pendingOwners));
    }
    if (this.mode !== 'topic' || this.byTopic.length !== 0) {
      fail('incomplete-clause', 'a sealed reply must end at a complete claim line', this.lineStart);
    }
    if (this.completed.length === 0) fail('empty-draft', 'there are no complete claims');
    this.ended = true;
    return this.completed.map(clause => ({...clause, citations: clause.citations.map(ref => ({...ref}))}));
  }

  private syntheticRecord(encoding: 'text' | 'bytes', length: number): FragmentRecord {
    this.fallbackPart++;
    return {part:this.fallbackPart, encoding, frameStart:0, frameEnd:length};
  }

  private requireWritable(): void {
    if (this.ended) fail('draft-ended', 'a sealed reply cannot receive fragments');
  }

  private reserve(length: number, record: FragmentRecord): void {
    const at = this.byteOffset + this.pending.length;
    if (at + length > DRAFT_BYTE_LIMIT) {
      fail('draft-size','the reply exceeds its byte budget',at,dedupe([...this.pendingOwners,record]));
    }
    if (at + length - this.lineStart > LINE_BYTE_LIMIT) {
      fail('clause-size','the claim line exceeds its byte budget',this.lineStart,[record]);
    }
  }

  private receive(bytes: readonly number[], record: FragmentRecord): void {
    for (const byte of bytes) {
      this.pending.push(byte);
      this.pendingOwners.push(record);
    }
    this.drain();
  }

  /**
   * Consumes complete scalars at the head of the pending bytes.  A scalar
   * still waiting for continuation bytes stays pending; bytes that can never
   * form a scalar also stay pending until sealing, so the seal report can
   * name every record that contributed them.
   */
  private drain(): void {
    let at = 0;
    while (at < this.pending.length) {
      const state = nextScalar(this.pending, at);
      if (state.kind === 'none' || state.kind === 'incomplete' || state.kind === 'invalid') break;
      this.accept(state.character);
      at += state.width;
    }
    if (at) {
      this.pending = this.pending.slice(at);
      this.pendingOwners = this.pendingOwners.slice(at);
    }
  }

  private accept(character: string): void {
    const width = Buffer.byteLength(character);
    if (character === '\r' || character === '\0') {
      fail('clause-character', 'a claim contains an invalid scalar, CR or NUL', this.byteOffset);
    }
    this.stream += character;
    switch (this.mode) {
      case 'topic': this.readTopic(character); break;
      case 'body': this.readBody(character); break;
      case 'escape': this.readEscape(character); break;
      case 'marker': this.readMarker(character,width); break;
    }
    this.byteOffset += width;
  }

  private readTopic(character: string): void {
    if (character === '|') {
      if (!this.byTopic) fail('clause-topic', 'topic label is empty', this.lineStart);
      this.mode = 'body';
      return;
    }
    const allowed = this.byTopic ? /[a-z0-9_-]/ : /[a-z]/;
    if (!allowed.test(character) || character.length !== 1 || this.byTopic.length >= LABEL_LIMIT) {
      fail('clause-topic', 'expected a lowercase topic label followed by a pipe', this.byteOffset);
    }
    this.byTopic += character;
  }

  private readBody(character: string): void {
    if (character === '\n') {
      this.completeLine();
    } else if (character === '\\') {
      this.mode = 'escape';
    } else if (character === '{') {
      this.mode = 'marker';
      this.markerStart = this.byteOffset;
      this.marker = '';
    } else if (character === '}') {
      fail('citation-syntax', 'unexpected closing brace outside a reference', this.byteOffset);
    } else {
      this.keep(character);
    }
  }

  private readEscape(character: string): void {
    if (character !== '\\' && character !== '{' && character !== '}') {
      fail('clause-escape', 'only a slash or brace can be escaped', this.byteOffset);
    }
    this.keep(character);
    this.mode = 'body';
  }

  private readMarker(character: string, width: number): void {
    if (character === '}') {
      if (this.refs.length >= REFERENCES_LIMIT) fail('citation-count', 'the claim has too many references', this.markerStart);
      this.refs.push(parseMarker(this.marker, this.markerStart, this.byteOffset + width));
      this.mode = 'body';
      return;
    }
    if (character.length !== 1 || !/[a-z0-9@:_\-.]/.test(character) || this.marker.length >= MARKER_LIMIT) {
      fail('citation-syntax', 'invalid or oversized source reference', this.byteOffset);
    }
    this.marker += character;
  }

  private keep(character: string): void {
    this.visibleBytes += Buffer.byteLength(character);
    if (this.visibleBytes > TEXT_BYTE_LIMIT) fail('clause-text', 'the claim text exceeds its byte limit', this.lineStart);
    this.visible += character;
  }

  private completeLine(): void {
    if (!this.visible.trim()) fail('clause-text', 'a claim needs visible text', this.lineStart);
    if (this.completed.length >= CLAUSE_LIMIT) fail('clause-count', 'the draft has too many claims', this.lineStart);
    const input: ClauseInput = {
      ordinal: this.completed.length + 1, topic: this.byTopic, text: this.visible,
      start: this.lineStart, end: this.byteOffset + 1, citations: this.refs,
    };
    this.completed.push({...input, digest: clauseDigest(input)});
    this.mode = 'topic';
    this.byTopic = '';
    this.visible = '';
    this.visibleBytes = 0;
    this.refs = [];
    this.lineStart = this.byteOffset + 1;
  }
}
