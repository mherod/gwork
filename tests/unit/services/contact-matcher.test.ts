import { describe, expect, it } from "bun:test";
import { ContactMatcher } from "../../../src/services/contact-matcher.ts";
import type { Person } from "../../../src/types/google-apis.ts";

describe("ContactMatcher", () => {
  const matcher = new ContactMatcher();

  it("uses secondary identifiers and reports each shared value once per distinct card", async () => {
    const first: Person = {
      resourceName: "people/c1",
      names: [{ displayName: "Alex Example" }],
      emailAddresses: [{ value: "me@example.com" }, { value: "team@example.com" }, { value: "team@example.com" }],
      phoneNumbers: [{ value: "+1 415 555 0100" }, { value: "+1 415 555 0101" }],
    };
    const second: Person = {
      resourceName: "people/c2",
      names: [{ displayName: "Alex Example" }],
      emailAddresses: [{ value: " TEAM@EXAMPLE.COM " }],
      phoneNumbers: [{ value: "+14155550101" }],
    };
    const result = await matcher.findDuplicates([first, { ...first }, second]);
    expect(result.totalContacts).toBe(2);
    expect(result.duplicates).toEqual([
      { type: "email", value: "team@example.com", confidence: 100, assessment: "identifier-and-name", contacts: [first, second] },
      { type: "phone", value: "+14155550101", confidence: 100, assessment: "identifier-and-name", contacts: [first, second] },
    ]);
  });

  it("prefers canonical numbers and preserves country-code and extension boundaries", async () => {
    const contacts: Person[] = [
      { phoneNumbers: [{ value: "07700 900123", canonicalForm: "+447700900123" }] },
      { phoneNumbers: [{ value: "00 44 7700 900123" }] },
      { phoneNumbers: [{ value: "07700 900123" }] },
      { phoneNumbers: [{ value: "+44 7700 900123 ext. 5", canonicalForm: "+447700900123" }] },
      { phoneNumbers: [{ value: "1234" }] },
      { phoneNumbers: [{ value: "1234" }] },
    ];
    const { duplicates } = await matcher.findDuplicates(contacts);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({
      type: "phone", value: "+447700900123", assessment: "identifier-only", contacts: contacts.slice(0, 2),
    });
  });

  it("excludes explicit profile fields and rejects non-email values", async () => {
    const profile = { source: { type: "PROFILE" } };
    const contacts: Person[] = [
      {
        names: [{ displayName: "Alex Example", metadata: profile }],
        emailAddresses: [{ value: "match@example.com", metadata: profile }, { value: "a b@example.com" }],
        phoneNumbers: [{ value: "+14155550100", metadata: profile }],
      },
      {
        names: [{ displayName: "Alex Example" }],
        emailAddresses: [{ value: "match@example.com" }, { value: "a b@example.com" }],
        phoneNumbers: [{ value: "+14155550100" }],
      },
    ];
    expect((await matcher.findDuplicates(contacts, { criteria: ["email", "phone", "name"] })).duplicates).toEqual([]);
  });

  it("keeps shared identifiers separate and treats larger or conflicting groups as ambiguous", async () => {
    const first: Person = {
      names: [{ displayName: "Alex Example" }],
      emailAddresses: [{ value: "work@example.com" }, { value: "home@example.com" }],
    };
    const second: Person = {
      names: [{ displayName: "Alex Example" }],
      emailAddresses: [{ value: "work@example.com" }],
    };
    const third: Person = {
      names: [{ displayName: "Unknown Contact" }],
      emailAddresses: [{ value: "work@example.com" }, { value: "home@example.com" }],
    };
    const result = await matcher.findDuplicates([first, second, third], { criteria: ["email", "name"] });
    expect(result.duplicates).toEqual([
      { type: "email", value: "work@example.com", confidence: 100, assessment: "identifier-only", contacts: [first, second, third] },
      { type: "email", value: "home@example.com", confidence: 100, assessment: "identifier-only", contacts: [first, third] },
    ]);
  });

  it("reports close names with a shared phone as corroborated evidence", async () => {
    const contacts: Person[] = [
      { names: [{ displayName: "Josh Example" }], phoneNumbers: [{ value: "+14155550100" }] },
      { names: [{ displayName: "Joshua Example" }], phoneNumbers: [{ value: "+14155550100" }] },
    ];
    const result = await matcher.findDuplicates(contacts, { criteria: ["phone", "name"] });
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0]?.assessment).toBe("identifier-and-name");
  });

  it("makes meaningful Unicode name matches opt-in and keeps them distinct from identifier matches", async () => {
    const contacts: Person[] = [
      { names: [{ displayName: "Unknown Contact" }] },
      { names: [{ displayName: "unknown contact" }] },
      { names: [{ displayName: "🐡" }] },
      { names: [{ displayName: "古川 桜" }] },
      { names: [{ displayName: "古川 桜 🌸" }] },
      { names: [{ displayName: "張 芳" }] },
    ];
    expect((await matcher.findDuplicates(contacts)).duplicates).toEqual([]);
    const result = await matcher.findDuplicates(contacts, { criteria: ["name"] });
    expect(result.duplicates).toEqual([
      { type: "name", confidence: 100, value: "古川 桜", assessment: "name-only", contacts: contacts.slice(3, 5) },
    ]);
  });

  it("rejects unknown criteria and invalid scores", async () => {
    for (const options of [{ criteria: ["organization"] }, { threshold: Number.NaN }, { threshold: 101 }]) {
      const error = await matcher.findDuplicates([], options).then(
        () => undefined, (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
    }
  });
});
