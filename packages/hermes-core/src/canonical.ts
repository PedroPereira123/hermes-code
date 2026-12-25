import type { DigestPort } from "./ports.ts";

function canonicalString(text: string): string {
  // RFC 8785 requires an error here: UTF-8 would turn every lone surrogate into the same bytes.
  if (!text.isWellFormed()) throw new TypeError("Texto com surrogate isolado não é canônico");
  return JSON.stringify(text);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * RFC 8785 (JCS). Keys are ordered by UTF-16 code units, with no Unicode normalization. An
 * `undefined` property is absent; `null` is a value.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return canonicalString(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Número não finito não é canônico");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    // `Array.from` also visits holes, which `map` would skip.
    return `[${Array.from(value, (item: unknown) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value !== "object" || !isPlainObject(value)) {
    throw new TypeError("Valor sem representação JSON canônica");
  }
  const fields = Object.keys(value)
    .sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => `${canonicalString(key)}:${canonicalizeJson(value[key])}`);
  return `{${fields.join(",")}}`;
}

/** Only for the text fields of the delivery contract; every other string is kept as it is. */
export const normalizeText = (text: string): string => text.replace(/\r\n?/g, "\n").trim();

/** Observation and bookkeeping: these change without any change to what is delivered. */
export const VOLATILE_FIELDS: ReadonlyArray<string> = [
  "acceptanceHistory",
  "account",
  "author",
  "checkedAt",
  "createdAt",
  "createdBy",
  "date",
  "lastAttempt",
  "lastObservedAt",
  "lastSeen",
  "lastSuccess",
  "reviewStale",
  "revision",
  "sync",
  "updatedAt",
  "verifiedAt",
  "verifiedBy",
];

/** State and planning of the work, which never create a new delivery revision. */
export const NON_MATERIAL_FIELDS: ReadonlyArray<string> = [
  "agent",
  "approval",
  "blocked",
  "dependencies",
  "due",
  "estimate",
  "execution",
  "met",
  "priority",
  "progress",
  "requiresReview",
  "review",
  "weight",
];

export interface DeliveryCriterion {
  readonly id: string;
  readonly text: string;
  readonly required?: boolean | undefined;
}

export interface DeliveryChild {
  readonly id: string;
  readonly deliveryContentHash: string;
}

export interface DeliveryPayload {
  readonly title: string;
  readonly description?: string | null | undefined;
  /** In domain order, which is part of the content. */
  readonly criteria?: ReadonlyArray<DeliveryCriterion> | undefined;
  readonly evidenceIds?: ReadonlyArray<string> | undefined;
  /** Only for groups: the direct children and the content each one delivers. */
  readonly children?: ReadonlyArray<DeliveryChild> | undefined;
}

const PAYLOAD_FIELDS = ["title", "description", "criteria", "evidenceIds", "children"];
const CRITERION_FIELDS = ["id", "text", "required"];
const CHILD_FIELDS = ["id", "deliveryContentHash"];

// An unclassified field is refused, so a new one cannot silently stay out of the hash.
function assertClassified(record: object, material: ReadonlyArray<string>): void {
  for (const key of Object.keys(record)) {
    if (material.includes(key)) continue;
    if (VOLATILE_FIELDS.includes(key) || NON_MATERIAL_FIELDS.includes(key)) continue;
    throw new TypeError(`Campo não classificado no conteúdo da entrega: ${key}`);
  }
}

function normalizeCriterion(criterion: DeliveryCriterion): DeliveryCriterion {
  assertClassified(criterion, CRITERION_FIELDS);
  const { id, text, required } = criterion;
  return { id, text: normalizeText(text), required };
}

function normalizeChildren(children: ReadonlyArray<DeliveryChild>): Array<DeliveryChild> {
  const byId = new Map<string, DeliveryChild>();
  for (const child of children) {
    assertClassified(child, CHILD_FIELDS);
    const { id, deliveryContentHash: hash } = child;
    if (byId.has(id)) throw new TypeError(`Filho repetido no conteúdo da entrega: ${id}`);
    byId.set(id, { id, deliveryContentHash: hash });
  }
  return [...byId.keys()].sort().flatMap((id) => byId.get(id) ?? []);
}

/** Keeps the material content only; evidence and children are sets, so they are ordered by ID. */
export function normalizeDeliveryPayload(payload: DeliveryPayload): DeliveryPayload {
  assertClassified(payload, PAYLOAD_FIELDS);
  const { title, description, criteria, evidenceIds, children } = payload;
  return {
    title: normalizeText(title),
    description: typeof description === "string" ? normalizeText(description) : description,
    criteria: criteria?.map(normalizeCriterion),
    evidenceIds: evidenceIds && [...new Set(evidenceIds)].sort(),
    children: children && normalizeChildren(children),
  };
}

export const deliveryContentHash = (payload: DeliveryPayload, digest: DigestPort): string =>
  digest.sha256Hex(canonicalizeJson(normalizeDeliveryPayload(payload)));

export interface DeliveryRevisionInput {
  readonly projectId: string;
  readonly nodeId: string;
  readonly sequence: number;
  readonly deliveryContentHash: string;
}

export function deliveryRevision(input: DeliveryRevisionInput, digest: DigestPort): string {
  const { projectId, nodeId, sequence, deliveryContentHash: contentHash } = input;
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new RangeError("Sequência de revisão inválida");
  }
  const identity = { projectId, nodeId, sequence, deliveryContentHash: contentHash };
  return digest.sha256Hex(canonicalizeJson(identity));
}
