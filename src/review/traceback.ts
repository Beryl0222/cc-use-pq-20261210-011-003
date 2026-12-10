import type { FragmentEncoding } from '../common/value.js';
import { fail } from '../common/value.js';
import type { ClaimIssue, IssueCode } from '../evidence/assessment.js';
import type { SelectedEvidence } from '../evidence/catalog.js';
import type { Decision, InputSpan } from '../reply/draft.js';
import type { JournalReport } from './journal.js';

export interface AnswerRange {
  start: number;
  end: number;
}

export interface WireOrigin {
  part: number;
  seq: number;
  encoding: FragmentEncoding;
  frame: AnswerRange;
  answer: AnswerRange;
  fragment: AnswerRange;
}

export interface CharacterOrigin {
  answer: AnswerRange;
  text: string;
  wire: WireOrigin[];
}

export interface CitationOrigin {
  marker: AnswerRange;
  wire: WireOrigin[];
  evidence: SelectedEvidence | null;
  issue: IssueCode | null;
}

export interface ClaimOrigin {
  caseKey: string;
  revision: number;
  ordinal: number;
  topic: string;
  statement: string;
  digest: string;
  answer: AnswerRange;
  wire: WireOrigin[];
  characters: CharacterOrigin[];
  fragments: FragmentOrigin[];
  citations: CitationOrigin[];
  issues: ClaimIssue[];
  currentReview: Decision | null;
  previousReviews: Decision[];
}

export interface FragmentOrigin {
  part: number;
  seq: number;
  encoding: FragmentEncoding;
  frame: AnswerRange;
  /** Bytes of the requested range that this record supplied. */
  answer: AnswerRange;
  /** Offsets of those bytes within the record itself. */
  fragment: AnswerRange;
  text: string;
}

export class AnswerOrigins {
  private readonly sources: readonly InputSpan[];
  private readonly replay: string | null;
  constructor(fragments: readonly InputSpan[], reply?: string) {
    this.sources = fragments;
    this.replay = reply ?? null;
    let cursor = 0;
    let lastFrameEnd = 0;
    for (const [index, fragment] of fragments.entries()) {
      if (fragment.part !== index + 1 || fragment.answerStart !== cursor || fragment.answerEnd <= cursor ||
          fragment.frameStart < lastFrameEnd || fragment.frameStart >= fragment.frameEnd) {
        fail('origin-order','fragment coverage is inconsistent');
      }
      cursor = fragment.answerEnd;
      lastFrameEnd = fragment.frameEnd;
    }
    if (this.replay !== null && Buffer.byteLength(this.replay) !== cursor) {
      fail('origin-order','decoded reply does not match fragment coverage');
    }
  }

  trace(range: AnswerRange): WireOrigin[] {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.end <= range.start) {
      fail('origin-range','answer range must be nonempty and use integer byte offsets');
    }
    let low = 0;
    let high = this.sources.length;
    while (low < high) {
      const mid = low + ((high - low) >>> 1);
      if (this.sources[mid]!.answerEnd > range.start) high = mid;
      else low = mid + 1;
    }
    const origins: WireOrigin[] = [];
    let cursor = range.start;
    for (let index = low; index < this.sources.length && cursor < range.end; index++) {
      const fragment = this.sources[index]!;
      if (fragment.answerStart > cursor) break;
      const until = Math.min(range.end,fragment.answerEnd);
      origins.push({
        part:fragment.part,
        seq:fragment.seq,
        encoding:fragment.encoding,
        frame:{start:fragment.frameStart,end:fragment.frameEnd},
        answer:{start:cursor,end:until},
        fragment:{start:cursor - fragment.answerStart,end:until - fragment.answerStart},
      });
      cursor = until;
    }
    if (cursor !== range.end) fail('origin-range','answer range extends beyond captured fragments');
    return origins;
  }

  /**
   * Groups the range into complete characters.  A character whose bytes were
   * split across records keeps every contributing record, so the reviewer can
   * see which original record supplied each part of the character.
   */
  characters(range: AnswerRange): CharacterOrigin[] {
    const reply = this.text();
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.end <= range.start || range.end > Buffer.byteLength(reply)) {
      fail('origin-range','answer range must be nonempty and inside the captured reply');
    }
    const out: CharacterOrigin[] = [];
    let at = 0;
    for (const character of Array.from(reply)) {
      const width = Buffer.byteLength(character);
      const next = at + width;
      if (next <= range.start) { at = next; continue; }
      if (at >= range.end) break;
      if (at < range.start || next > range.end) {
        fail('origin-range','answer range does not fall on character boundaries',at);
      }
      out.push({answer:{start:at,end:next},text:character,wire:this.trace({start:at,end:next})});
      at = next;
    }
    if (at !== range.end) fail('origin-range','answer range does not fall on character boundaries',at);
    return out;
  }

  /**
   * Lists the original records that carried the range.  Records that only
   * touch a character are still included, with their contribution to that
   * character visible through `characters`.
   */
  fragments(range: AnswerRange): FragmentOrigin[] {
    const bytes = Buffer.from(this.text(),'utf8');
    return this.trace(range).map(origin => ({
      part:origin.part, seq:origin.seq, encoding:origin.encoding, frame:origin.frame,
      answer:origin.answer, fragment:origin.fragment,
      text:bytes.subarray(origin.answer.start,origin.answer.end).toString('utf8'),
    }));
  }

  private text(): string {
    if (this.replay !== null) return this.replay;
    fail('origin-order','decoded reply text is unavailable for this capture');
  }
}

export function locateClaim(report: JournalReport, revision: number, ordinal: number): ClaimOrigin {
  const draft = report.drafts.find(candidate => candidate.revision === revision);
  if (!report.case || !draft) fail('origin-draft','no such draft in this capture');
  const selected = draft.claims[ordinal - 1];
  if (!selected || selected.claim.ordinal !== ordinal) fail('origin-claim','no sealed claim at that ordinal');
  const origins = new AnswerOrigins(draft.fragments,draft.reply);
  const claim = selected.claim;
  const answer = {start:claim.start,end:claim.end};
  const currentReview = draft.activeReviews.find(decision => decision.ordinal === ordinal) ?? null;
  return {
    caseKey:report.case.caseKey,revision,ordinal,topic:claim.topic,statement:claim.text,
    digest:claim.digest,answer,wire:origins.trace(answer),characters:origins.characters(answer),
    fragments:origins.fragments(answer),
    citations:selected.references.map(checked => {
      const marker = {start:checked.marker.markerStart,end:checked.marker.markerEnd};
      return {marker,wire:origins.trace(marker),evidence:checked.evidence,issue:checked.issue};
    }),
    issues:selected.issues,currentReview,
    previousReviews:draft.reviewHistory.filter(decision => decision.ordinal === ordinal && decision.seq !== currentReview?.seq),
  };
}
