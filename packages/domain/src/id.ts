export const CROCKFORD_BASE32 = "0123456789abcdefghjkmnpqrstvwxyz";

export const PUBLIC_ENTITY_PREFIXES = [
  "tsk",
  "prj",
  "app",
  "wks",
  "usr",
  "sts",
  "evt",
  "mbr",
  "out",
  "ins",
  "del",
  "epc",
  "inv",
  "btk",
  "prt",
  "att",
  "not",
  "nrv",
  "dep",
  "cmt",
  "apr",
  "ibx",
  "vtb",
  "opr",
  "aan",
  "arc",
  "asn",
  "wfd",
  "sch",
  "sjr",
  "rul",
  "eml",
  "air",
  "aip",
  "ara",
  "adg",
  "sec",
  "ttm",
  "ptm",
  "ptv",
  "rcr",
  "cex",
  "cfd",
  "cfo",
  "wcf",
  "ptf",
  "cyc",
  "ghw",
  "ghd",
  "ghl",
  "msg",
  "mry",
] as const;

export type PublicEntityPrefix = (typeof PUBLIC_ENTITY_PREFIXES)[number];

const VALID_PREFIX_SET = /*#__PURE__*/ new Set<string>(PUBLIC_ENTITY_PREFIXES);

export type EntityId<P extends PublicEntityPrefix> = `${P}_${string}`;

export type TaskPublicId = EntityId<"tsk">;
export type ProjectId = EntityId<"prj">;
export type BusinessAppId = EntityId<"app">;
export type WorkspaceId = EntityId<"wks">;
export type UserId = EntityId<"usr">;
export type StatusId = EntityId<"sts">;
export type EventId = EntityId<"evt">;
export type MembershipId = EntityId<"mbr">;
export type OutboxId = EntityId<"out">;
export type NamespaceId = EntityId<"ins">;
export type DeleteBatchId = EntityId<"del">;
export type RealtimeEpochId = EntityId<"epc">;
export type InvitationId = EntityId<"inv">;
export type BootstrapTokenId = EntityId<"btk">;
export type PasswordResetTokenId = EntityId<"prt">;
export type AttachmentId = EntityId<"att">;
export type NoteId = EntityId<"not">;
export type NoteRevisionId = EntityId<"nrv">;
export type TaskDependencyId = EntityId<"dep">;
export type TaskCommentId = EntityId<"cmt">;
export type TaskApprovalId = EntityId<"apr">;
export type InboxItemId = EntityId<"ibx">;
export type ProjectMessageId = EntityId<"msg">;
export type ProjectMessageReplyId = EntityId<"mry">;
export type ProjectViewTabId = EntityId<"vtb">;
export type ApprovalOperationId = EntityId<"opr">;
export type TaskApprovalAnswerId = EntityId<"aan">;
export type TaskApprovalReceiptId = EntityId<"arc">;
export type ApprovalSnapshotId = EntityId<"asn">;
export type WorkflowDeliveryId = EntityId<"wfd">;
export type ScheduledJobId = EntityId<"sch">;
export type ScheduledJobRunId = EntityId<"sjr">;
export type PublishedRuleRevisionId = EntityId<"rul">;
export type EmailNotificationId = EntityId<"eml">;
export type AiExecutionId = EntityId<"air">;
export type AiProposalId = EntityId<"aip">;
export type TaskApprovalReassignmentId = EntityId<"ara">;
export type ApprovalDelegationId = EntityId<"adg">;
export type SectionId = EntityId<"sec">;

/** Reserve the project's ULID in the section namespace for its unassigned group.
 * The row holds only the heading and position. Its tasks keep sectionId = null.
 */
export function unsectionedGroupId(projectId: ProjectId): SectionId {
  return `sec_${projectId.slice(4)}`;
}
export type TaskTemplateId = EntityId<"ttm">;
export type ProjectTemplateId = EntityId<"ptm">;
export type ProjectTemplateVersionId = EntityId<"ptv">;
export type TaskRecurrenceId = EntityId<"rcr">;
export type CsvExportId = EntityId<"cex">;
export type CustomFieldId = EntityId<"cfd">;
export type CustomFieldOptionId = EntityId<"cfo">;
export type WorkspaceCustomFieldId = EntityId<"wcf">;
export type PortfolioId = EntityId<"ptf">;
export type CycleId = EntityId<"cyc">;
export type GithubWebhookId = EntityId<"ghw">;
export type GithubWebhookDeliveryId = EntityId<"ghd">;
export type TaskGithubLinkId = EntityId<"ghl">;

const TIMESTAMP_LENGTH = 10;
const RANDOM_LENGTH = 16;
const ULID_LENGTH = TIMESTAMP_LENGTH + RANDOM_LENGTH;
const MAX_TIMESTAMP_MS = 0xffff_ffff_ffff; // 2^48 - 1
const MAX_80BIT_RANDOM = (1n << 80n) - 1n;

const BASE32_LOOKUP = new Map<string, bigint>(
  Array.from(CROCKFORD_BASE32).map((ch, idx) => [ch, BigInt(idx)]),
);

function encodeBigIntBase32(value: bigint, length: number): string {
  const chars = new Array<string>(length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    chars[i] = CROCKFORD_BASE32[Number(remaining & 31n)]!;
    remaining >>= 5n;
  }
  return chars.join("");
}

function bytesToBigInt80(bytes: Uint8Array): bigint {
  if (bytes.length < 10) {
    throw new RangeError(`Expected at least 10 random bytes, got ${bytes.length}`);
  }
  let value = 0n;
  for (let i = 0; i < 10; i += 1) {
    value = (value << 8n) | BigInt(bytes[i]!);
  }
  return value;
}

/**
 * Encodes a 48-bit Unix millisecond timestamp into 10 lowercase Crockford Base32 chars.
 */
export function encodeBase32Timestamp(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TIMESTAMP_MS) {
    throw new RangeError(`Timestamp out of 48-bit range: ${ms}`);
  }
  return encodeBigIntBase32(BigInt(ms), TIMESTAMP_LENGTH);
}

/**
 * Encodes the first 10 bytes (80 bits) into 16 lowercase Crockford Base32 chars.
 */
export function encodeBase32Random80(bytes: Uint8Array): string {
  return encodeBigIntBase32(bytesToBigInt80(bytes), RANDOM_LENGTH);
}

/**
 * Generates a prefixed lowercase ULID entity ID from explicit timestamp and random bytes.
 */
export function generateEntityId<P extends PublicEntityPrefix>(
  prefix: P,
  timestampMs: number,
  randomBytes: Uint8Array,
): EntityId<P> {
  const ts = encodeBase32Timestamp(timestampMs);
  const rand = encodeBase32Random80(randomBytes);
  return `${prefix}_${ts}${rand}`;
}

export interface MonotonicIdGeneratorDeps {
  now(): number;
  randomBytes(length: number): Uint8Array;
}

export interface MonotonicIdGenerator {
  next<P extends PublicEntityPrefix>(prefix: P): EntityId<P>;
}

/**
 * Creates a monotonic ULID entity ID generator.
 * Within the same millisecond, the 80-bit random component increments by 1
 * so generated IDs sort strictly in creation order.
 */
export function createMonotonicIdGenerator(
  deps: MonotonicIdGeneratorDeps,
): MonotonicIdGenerator {
  let lastTime = -1;
  let lastRandom = 0n;

  return {
    next<P extends PublicEntityPrefix>(prefix: P): EntityId<P> {
      const nowMs = deps.now();
      if (!Number.isInteger(nowMs) || nowMs < 0 || nowMs > MAX_TIMESTAMP_MS) {
        throw new RangeError(`Timestamp out of 48-bit range: ${nowMs}`);
      }

      if (nowMs <= lastTime) {
        if (lastRandom >= MAX_80BIT_RANDOM) {
          throw new Error("ULID 80-bit random component overflow within millisecond");
        }
        lastRandom += 1n;
      } else {
        const nextRandom = bytesToBigInt80(deps.randomBytes(10));
        lastTime = nowMs;
        lastRandom = nextRandom;
      }

      const ts = encodeBigIntBase32(BigInt(lastTime), TIMESTAMP_LENGTH);
      const rand = encodeBigIntBase32(lastRandom, RANDOM_LENGTH);
      return `${prefix}_${ts}${rand}`;
    },
  };
}

/**
 * Validates that a string matches `<prefix>_<26 lowercase Crockford Base32 chars>`
 * within the valid 48-bit ULID timestamp range.
 */
export function isValidEntityId<P extends PublicEntityPrefix>(
  prefix: P,
  value: string,
): value is EntityId<P> {
  const expectedPrefix = `${prefix}_`;
  if (!value.startsWith(expectedPrefix)) {
    return false;
  }
  const suffix = value.slice(expectedPrefix.length);
  if (suffix.length !== ULID_LENGTH) {
    return false;
  }
  const firstDigit = BASE32_LOOKUP.get(suffix[0]!);
  if (firstDigit === undefined || firstDigit > 7n) {
    return false;
  }
  for (let i = 0; i < suffix.length; i += 1) {
    if (!BASE32_LOOKUP.has(suffix[i]!)) {
      return false;
    }
  }
  return true;
}

/**
 * Decodes the 48-bit Unix millisecond timestamp from a valid prefixed entity ID.
 */
export function decodeEntityIdTimestamp(id: string): number {
  const sepIdx = id.indexOf("_");
  if (sepIdx <= 0) {
    throw new RangeError(`Invalid entity ID format: ${id}`);
  }
  const prefix = id.slice(0, sepIdx);
  if (!VALID_PREFIX_SET.has(prefix)) {
    throw new RangeError(`Invalid entity ID prefix: ${id}`);
  }
  const suffix = id.slice(sepIdx + 1);
  if (suffix.length !== ULID_LENGTH) {
    throw new RangeError(`Invalid entity ID length: ${id}`);
  }
  const firstDigit = BASE32_LOOKUP.get(suffix[0]!);
  if (firstDigit === undefined) {
    throw new RangeError(`Invalid Base32 character in entity ID: ${id}`);
  }
  if (firstDigit > 7n) {
    throw new RangeError(`Timestamp overflow in entity ID: ${id}`);
  }
  let ts = 0n;
  for (let i = 0; i < suffix.length; i += 1) {
    const digit = BASE32_LOOKUP.get(suffix[i]!);
    if (digit === undefined) {
      throw new RangeError(`Invalid Base32 character in entity ID: ${id}`);
    }
    if (i < TIMESTAMP_LENGTH) {
      ts = (ts << 5n) | digit;
    }
  }
  return Number(ts);
}
