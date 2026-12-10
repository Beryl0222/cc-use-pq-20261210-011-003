import { CAPTURE_LIMIT } from '../capture/frame.js';
import { canonical, equalHash, exact, fail, hashField, integer, object, sha256 } from '../common/value.js';
import type { AssessedClaim } from '../evidence/assessment.js';
import type { Decision, DraftView } from '../reply/draft.js';
import {
  AnswerOrigins,
  type AnswerRange,
  type CitationOrigin,
  type FragmentOrigin,
  type WireOrigin,
} from './traceback.js';
import type { CaseHeader, CapturePrefix, JournalReport } from './journal.js';

const FORMAT_LEGACY = 'review-packet/1';
const FORMAT_PROVENANCE = 'review-packet/2';
const PACKET_FORMATS = [FORMAT_LEGACY, FORMAT_PROVENANCE] as const;
const FORMAT = FORMAT_PROVENANCE;
type PacketFormat = typeof PACKET_FORMATS[number];

export interface Readiness {
  ready: boolean;
  reasons: string[];
  missingTopics: string[];
  returnedClauses: number[];
  unreviewedClauses: number[];
  invalidClauses: number[];
}

export function assessReadiness(header: CaseHeader | null, draft: DraftView | undefined): Readiness {
  const reasons: string[] = [];
  const missingTopics: string[] = [];
  const returnedClauses: number[] = [];
  const unreviewedClauses: number[] = [];
  const invalidClauses: number[] = [];
  if (!header) reasons.push('case-not-open');
  if (!draft) reasons.push('no-draft');
  else if (draft.state !== 'sealed') reasons.push('draft-not-sealed');

  if (header && draft?.state === 'sealed') {
    const topics = new Set(draft.claims.map(item => item.claim.topic));
    const decisions = new Map(draft.activeReviews.map(review => [review.ordinal,review]));
    for (const topic of header.topics) {
      if (!topics.has(topic.name)) missingTopics.push(topic.name);
    }
    for (const entry of draft.claims) {
      const ordinal = entry.claim.ordinal;
      if (entry.issues.length) invalidClauses.push(ordinal);
      const decision = decisions.get(ordinal);
      if (!decision) unreviewedClauses.push(ordinal);
      else if (decision.verdict === 'return') returnedClauses.push(ordinal);
    }
  }
  if (missingTopics.length) reasons.push('missing-topics');
  if (invalidClauses.length) reasons.push('unresolved-evidence');
  if (returnedClauses.length) reasons.push('returned-claims');
  if (unreviewedClauses.length) reasons.push('unreviewed-claims');
  return {ready:reasons.length === 0,reasons,missingTopics,returnedClauses,unreviewedClauses,invalidClauses};
}

interface PacketHeader {
  sourcePackSha256: string;
  capture: CapturePrefix;
  case: CaseHeader;
  revision: number;
  author: string;
}

interface LegacyWireOrigin {
  part: number;
  frame: AnswerRange;
  answer: AnswerRange;
  fragment: AnswerRange;
}

interface LegacyClaim {
  statement: AssessedClaim;
  review: Decision;
  answerFrames: LegacyWireOrigin[];
}

interface ProvenanceClaim {
  statement: AssessedClaim;
  review: Decision;
  answer: AnswerRange;
  answerFrames: WireOrigin[];
  fragments: FragmentOrigin[];
  citations: CitationOrigin[];
}

interface LegacyPacketBody extends PacketHeader {
  format: typeof FORMAT_LEGACY;
  claims: LegacyClaim[];
}

interface ProvisionedPacketBody extends PacketHeader {
  format: typeof FORMAT_PROVENANCE;
  claims: ProvenanceClaim[];
}

export type PacketBody = LegacyPacketBody | ProvisionedPacketBody;

export type ReviewPacket = PacketBody & {packetSha256: string};

export function makePacket(report: JournalReport, sourcePackSha256: string, revision?: number): ReviewPacket {
  if (report.framing.partialBytes) fail('packet-partial','a partial capture tail cannot be included in a packet');
  const draft = revision === undefined
    ? report.drafts.at(-1)
    : report.drafts.find(candidate => candidate.revision === revision);
  const state = assessReadiness(report.case,draft);
  if (!state.ready || !draft || !report.case) fail('packet-blocked',canonical(state));
  const decisions = new Map(draft.activeReviews.map(review => [review.ordinal,review]));
  const origins = new AnswerOrigins(draft.fragments,draft.reply);
  const body: ProvisionedPacketBody = {
    format:FORMAT, sourcePackSha256, capture:report.capture, case:report.case,
    revision:draft.revision,author:draft.author,
    claims:draft.claims.map(statement => {
      const answer = {start:statement.claim.start,end:statement.claim.end};
      return {
        statement,
        review:decisions.get(statement.claim.ordinal)!,
        answer,
        answerFrames:origins.trace(answer),
        fragments:origins.fragments(answer),
        citations:statement.references.map(checked => ({
          marker:{start:checked.marker.markerStart,end:checked.marker.markerEnd},
          wire:origins.trace({start:checked.marker.markerStart,end:checked.marker.markerEnd}),
          evidence:checked.evidence,issue:checked.issue,
        })),
      };
    }),
  };
  return {...body,packetSha256:sha256(canonical(body))};
}

/**
 * Historical packets recorded only the record ordinal and the byte ranges;
 * later fields are stripped so a stored packet still compares byte-for-byte.
 */
function legacyFrames(origins: WireOrigin[]): LegacyWireOrigin[] {
  return origins.map(({part,frame,answer,fragment}) => ({part,frame,answer,fragment}));
}

/** Reconstructs a historical packet in its original, provenance-free shape. */
function legacyPacket(report: JournalReport, sourcePackSha256: string, revision: number): ReviewPacket {
  if (report.framing.partialBytes) fail('packet-partial','a partial capture tail cannot be included in a packet');
  const draft = report.drafts.find(candidate => candidate.revision === revision);
  const state = assessReadiness(report.case,draft);
  if (!state.ready || !draft || !report.case) fail('packet-blocked',canonical(state));
  const decisions = new Map(draft.activeReviews.map(review => [review.ordinal,review]));
  const origins = new AnswerOrigins(draft.fragments,draft.reply);
  const body: PacketBody = {
    format:FORMAT_LEGACY, sourcePackSha256, capture:report.capture, case:report.case,
    revision:draft.revision,author:draft.author,claims:draft.claims.map(statement => ({
      statement,review:decisions.get(statement.claim.ordinal)!,
      answerFrames:legacyFrames(origins.trace({start:statement.claim.start,end:statement.claim.end})),
    })),
  };
  return {...body,packetSha256:sha256(canonical(body))};
}

export interface PacketSelector {
  format: PacketFormat;
  bytes: number;
  sha256: string;
  sourcePackSha256: string;
  revision: number;
}

export function selectPacket(value: unknown): PacketSelector {
  const packet = object(value,'review packet');
  exact(packet,['format','sourcePackSha256','capture','case','revision','author','claims','packetSha256'],'review packet');
  const format = packet.format;
  if (typeof format !== 'string' || !(PACKET_FORMATS as readonly string[]).includes(format)) {
    fail('packet-version','unsupported review packet format');
  }
  const {packetSha256, ...body} = packet;
  if (!equalHash(sha256(canonical(body)),hashField(packetSha256,'packet digest'))) {
    fail('packet-digest','review packet has been modified');
  }
  const capture = object(packet.capture,'capture prefix');
  exact(capture,['bytes','sha256','frames','repeatedFrames'],'capture prefix');
  return {
    format:format as PacketFormat,
    bytes:integer(capture.bytes,1,CAPTURE_LIMIT,'capture prefix bytes'),
    sha256:hashField(capture.sha256,'capture prefix digest'),
    sourcePackSha256:hashField(packet.sourcePackSha256,'source pack digest'),
    revision:integer(packet.revision,1,64,'packet revision'),
  };
}

export function verifyPacket(report: JournalReport, sourcePackSha256: string, packet: unknown): ReviewPacket {
  const selector = selectPacket(packet);
  if (!equalHash(sourcePackSha256,selector.sourcePackSha256)) fail('packet-catalog','wrong source pack for this packet');
  if (report.capture.bytes !== selector.bytes || !equalHash(report.capture.sha256,selector.sha256)) {
    fail('packet-capture','the capture prefix differs from the issued input');
  }
  const expected = selector.format === FORMAT_LEGACY
    ? legacyPacket(report,sourcePackSha256,selector.revision)
    : makePacket(report,sourcePackSha256,selector.revision);
  if (canonical(expected) !== canonical(packet)) {
    fail('packet-replay','packet differs from the reconstructed claims, review decisions or source evidence');
  }
  return expected;
}
