import type { Person } from "../types/google-apis.ts";
import { ArgumentError } from "./errors.ts";
import { validateConfidenceScore } from "./validators.ts";

type Criterion = "email" | "phone" | "name";
type Identifier = Exclude<Criterion, "name">;
interface ContactField {
  metadata?: { source?: { type?: string | null } };
}

export interface DuplicateGroup {
  type: Criterion;
  value: string;
  /** Identifier equality or name similarity on a scale of 0–100. */
  confidence: number;
  assessment: "identifier-and-name" | "identifier-only" | "name-only";
  contacts: Person[];
}

export interface DuplicateResult {
  duplicates: DuplicateGroup[];
  totalDuplicates: number;
  totalContacts: number;
}

const identifiers = ["email", "phone"] as const;
const placeholderName = /^(?:unknown(?: contact)?|unnamed(?: contact)?|no name|new contact|test(?: contact)?|n a|tbd)$/;
const evidenceRank = { "identifier-and-name": 2, "identifier-only": 1, "name-only": 0 };

function savedFields<T extends ContactField>(fields?: T[]): T[] {
  return (fields ?? []).filter(({ metadata }) => !metadata?.source?.type || metadata.source.type === "CONTACT");
}

function normalizeName(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function normalizeEmail(value?: string | null): string | undefined {
  const email = value?.trim().toLowerCase();
  return email && /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(email) ? email : undefined;
}

function normalizePhone(value?: string | null): string | undefined {
  const phone = value?.trim();
  if (!phone || !/^\+?[\d ().-]+$/.test(phone)) return undefined;
  const digits = phone.replace(/\D/g, "");
  const international = phone.startsWith("+") || digits.startsWith("00");
  const number = international && !phone.startsWith("+") ? digits.slice(2) : digits;
  if (!/^\d{7,15}$/.test(number) || (international && number.startsWith("0"))) return undefined;
  return international ? "+" + number : number;
}

function contactIdentifiers(contact: Person, type: Identifier): Set<string> {
  const items = type === "email"
    ? savedFields(contact.emailAddresses).map(({ value }) => normalizeEmail(value))
    : savedFields(contact.phoneNumbers).map(({ value, canonicalForm }) => {
      // Keep extensions and non-number values from collapsing into a shared main line.
      const number = normalizePhone(value);
      return value?.trim() && !number ? undefined : normalizePhone(canonicalForm) ?? number;
    });
  return new Set(items.filter((value): value is string => value !== undefined));
}

function contactName(contact: Person) {
  for (const { displayName } of savedFields(contact.names)) {
    if (!displayName) continue;
    const normalized = normalizeName(displayName);
    if (/\p{L}.*\p{L}/u.test(normalized) && !placeholderName.test(normalized)) {
      return { value: displayName, normalized: [...normalized] };
    }
  }
  return undefined;
}

function nameSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const previous = row[j]!;
      row[j] = Math.min(previous + 1, row[j - 1]! + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
      diagonal = previous;
    }
  }
  const maxLength = Math.max(a.length, b.length);
  return Math.round(100 * (maxLength - row[b.length]!) / maxLength);
}

function sharesIdentifier(a: Set<string>[], b: Set<string>[]): boolean {
  for (const [index, keys] of a.entries()) {
    for (const key of keys) {
      if (b[index]!.has(key)) return true;
    }
  }
  return false;
}

export class ContactMatcher {
  calculateNameSimilarity(a: string, b: string): number {
    return nameSimilarity([...normalizeName(a)], [...normalizeName(b)]);
  }

  async findDuplicates(contacts: Person[], options: { criteria?: string[]; threshold?: number } = {}): Promise<DuplicateResult> {
    const { criteria = [...identifiers], threshold = 80 } = options;
    if (!Number.isFinite(threshold)) throw new ArgumentError("Name similarity threshold must be a finite number");
    validateConfidenceScore(threshold);
    if (criteria.length === 0 || criteria.some((criterion) => !["email", "phone", "name"].includes(criterion))) {
      throw new ArgumentError("Duplicate criteria must be email, phone, or name");
    }

    const unique = new Map<string | Person, Person>();
    for (const contact of contacts) {
      const key = contact.resourceName || contact;
      if (!unique.has(key)) unique.set(key, contact);
    }

    const selected = identifiers.filter((identifier) => criteria.includes(identifier));
    const records = [...unique.values()].map((contact) => ({
      contact,
      name: contactName(contact),
      keys: selected.map((type) => contactIdentifiers(contact, type)),
    }));
    const duplicates: DuplicateGroup[] = [];

    for (const [index, type] of selected.entries()) {
      const groups = new Map<string, typeof records>();
      for (const record of records) {
        for (const value of record.keys[index]!) {
          const matches = groups.get(value) ?? [];
          matches.push(record);
          groups.set(value, matches);
        }
      }
      for (const [value, matches] of groups) {
        if (matches.length < 2) continue;
        const [first, second] = matches;
        const corroborated = matches.length === 2 && first?.name && second?.name
          && nameSimilarity(first.name.normalized, second.name.normalized) >= 80;
        duplicates.push({
          type,
          value,
          confidence: 100,
          assessment: corroborated ? "identifier-and-name" : "identifier-only",
          contacts: matches.map(({ contact }) => contact),
        });
      }
    }

    if (criteria.includes("name")) {
      const named = records.flatMap(({ name, keys, contact }) => name ? [{ name, keys, contact }] : []);
      for (const [index, first] of named.entries()) {
        for (let next = index + 1; next < named.length; next++) {
          const second = named[next]!;
          const a = first.name.normalized;
          const b = second.name.normalized;
          const maxLength = Math.max(a.length, b.length);
          const maxSimilarity = Math.round(100 * Math.min(a.length, b.length) / maxLength);
          if (maxSimilarity < threshold || sharesIdentifier(first.keys, second.keys)) continue;
          const confidence = nameSimilarity(a, b);
          if (confidence >= threshold) {
            duplicates.push({
              type: "name",
              value: first.name.value,
              confidence,
              assessment: "name-only",
              contacts: [first.contact, second.contact],
            });
          }
        }
      }
    }

    duplicates.sort((a, b) => evidenceRank[b.assessment] - evidenceRank[a.assessment] || b.confidence - a.confidence);
    return { duplicates, totalDuplicates: duplicates.length, totalContacts: records.length };
  }
}
