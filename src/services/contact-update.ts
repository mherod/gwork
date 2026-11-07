import type { Person } from "../types/google-apis.ts";
import { ArgumentError } from "./errors.ts";

const fields = {
  "first-name": ["names", "givenName"],
  "last-name": ["names", "familyName"],
  email: ["emailAddresses", "value"],
  phone: ["phoneNumbers", "value"],
  organization: ["organizations", "name"],
  "job-title": ["organizations", "title"],
} as const;

export interface ContactFieldChange {
  field: keyof typeof fields;
  oldValue: string;
  newValue: string;
}

export function parseContactUpdate(args: string[]) {
  const fieldArgs: string[] = [];
  const seen = new Set<string>();
  let ifMatch: string | undefined;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (["--dry-run", "--if-match", "--format", "-f"].includes(flag)) {
      const canonical = flag === "-f" ? "--format" : flag;
      if (seen.has(canonical)) throw new ArgumentError(`Duplicate ${canonical}`);
      seen.add(canonical);
      if (flag === "--dry-run") { dryRun = true; continue; }
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new ArgumentError(`Supply a value for ${flag}`);
      if (flag === "--if-match") ifMatch = value;
      else {
        if (value !== "json") throw new ArgumentError("Update --format must be json");
        json = true;
      }
    } else {
      fieldArgs.push(flag);
      if (flag !== "--confirm" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) {
        fieldArgs.push(args[++i]!);
      }
    }
  }
  return { changes: parseContactChanges(fieldArgs), dryRun, ifMatch, json };
}

export function parseContactChanges(args: string[]): ContactFieldChange[] {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--confirm") continue;
    const name = flag.replace(/^--(?:old-)?/, "");
    if (!flag.startsWith("--") || !Object.hasOwn(fields, name)) {
      throw new ArgumentError(`Unknown update option: ${flag}`);
    }
    const value = args[++i];
    if (value === undefined || value.startsWith("--") || values.has(flag)) {
      throw new ArgumentError(`Supply exactly one value for ${flag}`);
    }
    values.set(flag, value);
  }
  const changes: ContactFieldChange[] = [];
  for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
    const oldValue = values.get(`--old-${field}`);
    const newValue = values.get(`--${field}`);
    if (oldValue === undefined && newValue === undefined) continue;
    if (oldValue === undefined || newValue === undefined) {
      throw new ArgumentError(`Supply both --old-${field} and --${field}`);
    }
    if (!newValue) throw new ArgumentError(`--${field} must not be empty`);
    changes.push({ field, oldValue, newValue });
  }
  if (!changes.length) throw new ArgumentError("Supply at least one old/new field pair");
  return changes;
}

/** Compare every expectation against the same snapshot before constructing a write. */
export function buildContactUpdate(current: Person, changes: ContactFieldChange[], ifMatch?: string) {
  if (ifMatch !== undefined && current.etag !== ifMatch) {
    throw new ArgumentError("Contact version does not match --if-match; read it again before updating");
  }
  if (!changes.length) throw new ArgumentError("Supply at least one old/new field pair");
  const person: Person = { etag: current.etag, metadata: current.metadata };
  const mask = new Set<string>();
  for (const { field, oldValue, newValue } of changes) {
    const [group, key] = fields[field];
    const entries = (current[group] ?? []) as Record<string, unknown>[];
    const matches = entries.flatMap((entry, index) => (entry[key] ?? "") === oldValue ? [index] : []);
    // Empty expectations assert absence, never select one blank entry among populated entries.
    if ((oldValue === "" && entries.some(entry => entry[key])) ||
        (entries.length > 0 && matches.length !== 1) ||
        (entries.length === 0 && oldValue !== "")) {
      throw new ArgumentError(`Old value for --${field} does not uniquely match the current contact; read it again before updating`);
    }
    const index = matches[0] ?? 0;
    const updated = (person[group] ?? entries.map(entry => ({ ...entry }))) as Record<string, unknown>[];
    updated[index] = { ...updated[index], [key]: newValue };
    person[group] = updated;
    mask.add(group);
  }
  return { person, updatePersonFields: [...mask].join(",") };
}
