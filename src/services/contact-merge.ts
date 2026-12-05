import type { Person } from "../types/google-apis.ts";
import { ArgumentError } from "./errors.ts";

type MergeFields = Pick<Person, "emailAddresses" | "phoneNumbers" | "addresses">;

function targetPrimary(index: number, metadata?: { sourcePrimary?: boolean | null }) {
  return index === 0 && metadata?.sourcePrimary === true ? { metadata: { sourcePrimary: true } } : {};
}

function appendDistinct<T>(target: T[], sources: T[], key: (entry: T) => string) {
  const seen = new Set(target.map(key));
  const additions = sources.filter((entry) => {
    const value = key(entry);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
  return { additions, combined: [...target, ...additions] };
}

export function buildContactMerge(target: Person, sources: Person[]) {
  const targetSources = target.metadata?.sources?.filter((source) => source.type === "CONTACT");
  if (targetSources?.length !== 1 || !targetSources[0]?.etag) {
    throw new ArgumentError("The target needs one versioned Google contact source");
  }

  // Google returns a contact-only view for these reads. Send writable values only.
  // The existing target entries stay in order, including any duplicates already there.
  const emailAddresses = [target, ...sources].map((p, index) => (p.emailAddresses ?? [])
    .map(({ value, type, displayName, metadata }) => ({ value, type, displayName, ...targetPrimary(index, metadata) })));
  const phoneNumbers = [target, ...sources].map((p, index) => (p.phoneNumbers ?? [])
    .map(({ value, type, metadata }) => ({ value, type, ...targetPrimary(index, metadata) })));
  const addresses = [target, ...sources].map((p, index) => (p.addresses ?? [])
    .map(({ formattedValue, streetAddress, extendedAddress, poBox, city, region,
      postalCode, country, countryCode, type, metadata }) => ({
      formattedValue, streetAddress, extendedAddress, poBox, city, region,
      postalCode, country, countryCode, type, ...targetPrimary(index, metadata),
    })));

  const emails = appendDistinct(emailAddresses[0]!, emailAddresses.slice(1).flat(),
    ({ value }) => value?.trim().toLowerCase() ?? "");
  const phones = appendDistinct(phoneNumbers[0]!, phoneNumbers.slice(1).flat(),
    ({ value }) => value?.trim() ?? "");
  const postal = appendDistinct(addresses[0]!, addresses.slice(1).flat(), ({ type: _type, metadata: _metadata, ...address }) => {
    const values = Object.values(address).map((value) => value?.trim() ?? "");
    return values.some(Boolean) ? JSON.stringify(values) : "";
  });

  const person: Person = { etag: target.etag, metadata: { sources: targetSources } };
  const additions: MergeFields = {};
  if (emails.additions.length) {
    person.emailAddresses = emails.combined;
    additions.emailAddresses = emails.additions;
  }
  if (phones.additions.length) {
    person.phoneNumbers = phones.combined;
    additions.phoneNumbers = phones.additions;
  }
  if (postal.additions.length) {
    person.addresses = postal.combined;
    additions.addresses = postal.additions;
  }
  return { person, additions, updatePersonFields: Object.keys(additions).join(",") };
}
