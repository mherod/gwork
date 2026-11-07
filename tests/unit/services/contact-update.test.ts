import { describe, expect, it, mock } from "bun:test";
import { buildContactUpdate, parseContactChanges, parseContactUpdate } from "../../../src/services/contact-update.ts";
import { ContactsService } from "../../../src/services/contacts-service.ts";

describe("guarded contact updates", () => {
  it("rejects missing, empty, duplicate and unsupported update options", () => {
    for (const options of [["--if-match"], ["--if-match", ""], ["--if-match", "--dry-run"],
      ["--if-match", "v1", "--if-match", "v2"], ["--dry-run", "--dry-run"],
      ["--format", "xml"], ["--format", "json", "-f", "json"]]) {
      expect(() => parseContactUpdate(["--old-phone", "123", "--phone", "456", ...options])).toThrow();
    }
  });
  it("requires a pair for every edited field", () => {
    for (const args of [[], ["--email", "new@example.com"], ["--old-email", "old@example.com"],
      ["--phone", "123", "--old-phone"], ["--typo", "x"],
      ["--phone", "123", "--phone", "456", "--old-phone", ""],
      ["--old-phone", "123", "--phone", ""]]) {
      expect(() => parseContactChanges(args)).toThrow();
    }
  });
  it("preserves other entries, labels, version metadata and the source snapshot", () => {
    const current = { etag: "v1", metadata: { sources: [{ type: "CONTACT", etag: "s1" }] },
      emailAddresses: [{ value: "old@example.com", type: "work" }, { value: "other@example.com" }],
      phoneNumbers: [{ value: "123" }] };
    const result = buildContactUpdate(current, parseContactChanges([
      "--old-email", "old@example.com", "--email", "new@example.com", "--confirm",
    ]));
    expect(result).toEqual({ person: { etag: "v1", metadata: current.metadata,
      emailAddresses: [{ value: "new@example.com", type: "work" }, { value: "other@example.com" }] },
      updatePersonFields: "emailAddresses" });
    expect(current.emailAddresses[0]?.value).toBe("old@example.com");
  });
  it("rejects stale and duplicate matches", () => {
    for (const phoneNumbers of [[{ value: "different" }], [{ value: "123" }, { value: "123" }]]) {
      expect(() => buildContactUpdate({ phoneNumbers }, [{ field: "phone", oldValue: "123", newValue: "456" }])).toThrow("does not uniquely match");
    }
  });
  it("only accepts empty expectations for unset fields", () => {
    const changes = parseContactChanges(["--old-phone", "", "--phone", "123"]);
    expect(buildContactUpdate({}, changes).person.phoneNumbers).toEqual([{ value: "123" }]);
    expect(() => buildContactUpdate({ phoneNumbers: [{ value: "456" }, {}] }, changes)).toThrow();
  });
  it("updates names and job title independently", () => {
    const result = buildContactUpdate({ names: [{ givenName: "Old", familyName: "Name" }],
      organizations: [{ name: "Example", title: "Old role" }] }, parseContactChanges([
      "--old-first-name", "Old", "--first-name", "New", "--old-last-name", "Name", "--last-name", "Surname",
      "--old-job-title", "Old role", "--job-title", "New role",
    ]));
    expect(result.person.names).toEqual([{ givenName: "New", familyName: "Surname" }]);
    expect(result.person.organizations).toEqual([{ name: "Example", title: "New role" }]);
    expect(result.updatePersonFields).toBe("names,organizations");
  });
  it("rejects the whole operation when one expectation fails", () => {
    const current = { names: [{ givenName: "Old" }], phoneNumbers: [{ value: "123" }] };
    expect(() => buildContactUpdate(current, parseContactChanges([
      "--old-first-name", "Old", "--first-name", "New", "--old-phone", "stale", "--phone", "456",
    ]))).toThrow();
    expect(current.names[0]?.givenName).toBe("Old");
  });

  it("never sends a write after a stale read and sends version metadata on a match", async () => {
    // Avoid construction/authentication and the real token store entirely.
    const service = Object.create(ContactsService.prototype) as ContactsService;
    const update = mock(async () => ({ data: { resourceName: "people/123" } }));
    Object.assign(service, {
      initialize: async () => {}, ensureInitialized: () => {},
      getContact: async () => ({ etag: "v1", metadata: { sources: [{ type: "CONTACT", etag: "s1" }] }, phoneNumbers: [{ value: "123" }] }),
      people: { people: { updateContact: update } },
    });
    const failure = await service.updateContactFields("people/123", [{ field: "phone", oldValue: "stale", newValue: "456" }]).then(
      () => undefined, (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(update).not.toHaveBeenCalled();
    const changes = [{ field: "phone" as const, oldValue: "123", newValue: "456" }];
    const preview = await service.previewContactUpdate("people/123", changes, "v1");
    expect(preview).toEqual({ dryRun: true, resourceName: "people/123", etag: "v1", changes, updatePersonFields: "phoneNumbers" });
    expect(update).not.toHaveBeenCalled();
    for (const operation of [() => service.previewContactUpdate("people/123", changes, "stale"),
      () => service.updateContactFields("people/123", changes, "stale")]) {
      const error = await operation().then(() => undefined, (err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("version does not match");
    }
    expect(update).not.toHaveBeenCalled();
    await service.updateContactFields("people/123", changes, "v1");
    expect(update).toHaveBeenCalledWith({ resourceName: "people/123", updatePersonFields: "phoneNumbers",
      requestBody: { etag: "v1", metadata: { sources: [{ type: "CONTACT", etag: "s1" }] }, phoneNumbers: [{ value: "456" }] } });
  });
});
