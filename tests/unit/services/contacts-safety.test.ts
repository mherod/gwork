import { describe, expect, it, mock } from "bun:test";
import { ContactsService } from "../../../src/services/contacts-service.ts";
import type { Person, PersonResponse } from "../../../src/types/google-apis.ts";

const personFields = "names,emailAddresses,phoneNumbers,addresses,metadata";

function mockService(people: object) {
  return Object.assign(Object.create(ContactsService.prototype) as ContactsService, {
    DEFAULT_PERSON_FIELDS: personFields,
    initialize: () => Promise.resolve(),
    ensureInitialized: () => {},
    people: { people },
  });
}

function saved(resourceName: string): Person {
  return { resourceName, memberships: [{ contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } }] };
}

describe("contacts pagination", () => {
  it("continues past custom-label cards and repeated resource IDs with a stable request shape", async () => {
    const a = saved("people/c1");
    const b = saved("people/c2");
    const customLabelOnly: Person = { resourceName: "people/c3", memberships: [
      { contactGroupMembership: { contactGroupResourceName: "contactGroups/custom" } },
    ] };
    const list = mock<() => Promise<{ data: PersonResponse }>>()
      .mockResolvedValueOnce({ data: { connections: [customLabelOnly, a], nextPageToken: "next" } })
      .mockResolvedValueOnce({ data: { connections: [a], nextPageToken: "last" } })
      .mockResolvedValueOnce({ data: { connections: [b], nextPageToken: "unused" } });
    const service = mockService({ connections: { list } });

    expect(await service.listAllContacts(undefined, { maxResults: 2, savedOnly: true })).toEqual([a, b]);
    const request = {
      resourceName: "people/me",
      pageSize: 2,
      personFields: personFields + ",memberships",
      sortOrder: "LAST_NAME_ASCENDING",
    };
    expect(list.mock.calls).toEqual([
      [{ ...request, pageToken: undefined }],
      [{ ...request, pageToken: "next" }],
      [{ ...request, pageToken: "last" }],
    ]);
  });

  it("paginates a limit above Google's page cap and stops at the requested number of unique cards", async () => {
    const firstPage = Array.from({ length: 1000 }, (_, index) => ({ resourceName: "people/c" + index }));
    const firstOnPageTwo = { resourceName: "people/c1000" };
    const list = mock<() => Promise<{ data: PersonResponse }>>()
      .mockResolvedValueOnce({ data: { connections: firstPage, nextPageToken: "next" } })
      .mockResolvedValueOnce({ data: { connections: [firstPage[0]!, firstOnPageTwo, { resourceName: "people/c1001" }] } });
    const service = mockService({ connections: { list } });

    expect(await service.listAllContacts("names", { maxResults: 1001 })).toEqual([...firstPage, firstOnPageTwo]);
    expect(list.mock.calls).toEqual([undefined, "next"].map((pageToken) => [{
      resourceName: "people/me", pageSize: 1000, personFields: "names", sortOrder: "LAST_NAME_ASCENDING", pageToken,
    }]));
  });
});

interface UpdateRequest {
  resourceName: string;
  updatePersonFields: string;
  requestBody: Person;
}

const target: Person = {
  resourceName: "people/target",
  etag: "person-version",
  metadata: { sources: [
    { type: "CONTACT", id: "target-source", etag: "contact-version" },
    { type: "PROFILE", id: "profile-source", etag: "profile-version" },
  ] },
  emailAddresses: [{ value: "first@example.com", type: "home" }, { value: "second@example.com", type: "work" }],
  phoneNumbers: [{ value: "+14155550100", type: "mobile" }],
  addresses: [{ streetAddress: "1 Example Way", city: "Exampletown", type: "home" }],
  names: [{ givenName: "Taylor" }],
  memberships: [{ contactGroupMembership: { contactGroupResourceName: "contactGroups/friends" } }],
};
const source: Person = {
  resourceName: "people/source",
  emailAddresses: [{ value: " FIRST@EXAMPLE.COM " }, { value: "third@example.com", type: "work" }],
  phoneNumbers: [{ value: "+14155550101", type: "work" }],
  addresses: [{ streetAddress: "2 Example Way", city: "Exampletown", type: "work" }],
  names: [{ givenName: "Alex" }],
};

function mockMerge(people: Record<string, Person> = { "people/target": target, "people/source": source }) {
  const get = mock(({ resourceName }: { resourceName: string }) => Promise.resolve({ data: people[resourceName] }));
  const updateContact = mock(({ resourceName }: UpdateRequest) =>
    Promise.resolve({ data: { resourceName, etag: "updated-version" } }));
  const deleteContact = mock(() => Promise.resolve());
  const batchDeleteContacts = mock(() => Promise.resolve());
  const service = Object.assign(mockService({ get, updateContact }), { deleteContact, batchDeleteContacts });
  return { service, get, updateContact, deleteContact, batchDeleteContacts };
}

describe("contacts merge", () => {
  it("previews contact-only reads and reports additions without writing", async () => {
    const { service, get, updateContact, deleteContact, batchDeleteContacts } = mockMerge();
    const result = await service.mergeContacts(["source"], "target", { ifMatch: "person-version" });

    expect(get.mock.calls).toEqual(["people/target", "people/source"].map((resourceName) => [{
      resourceName, personFields, sources: ["READ_SOURCE_TYPE_CONTACT"],
    }]));
    expect(result).toMatchObject({
      dryRun: true,
      target: "people/target",
      sources: ["people/source"],
      etag: "person-version",
      updatePersonFields: "emailAddresses,phoneNumbers,addresses",
      additions: {
        emailAddresses: [{ value: "third@example.com", type: "work" }],
        phoneNumbers: [{ value: "+14155550101", type: "work" }],
        addresses: [{ streetAddress: "2 Example Way", city: "Exampletown", type: "work" }],
      },
    });
    expect(result).not.toHaveProperty("mergedContact");
    expect(updateContact).not.toHaveBeenCalled();
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("writes just the versioned target and retains existing target values in order", async () => {
    const { service, updateContact, deleteContact, batchDeleteContacts } = mockMerge();
    await service.mergeContacts(["people/source"], "people/target", { dryRun: false, ifMatch: "person-version" });

    expect(updateContact).toHaveBeenCalledTimes(1);
    const write = updateContact.mock.calls[0]![0];
    expect(write.resourceName).toBe("people/target");
    expect(write.updatePersonFields).toBe("emailAddresses,phoneNumbers,addresses");
    expect(write.requestBody).toMatchObject({
      etag: "person-version",
      metadata: { sources: [{ type: "CONTACT", id: "target-source", etag: "contact-version" }] },
      emailAddresses: [...target.emailAddresses!, source.emailAddresses![1]],
      phoneNumbers: [...target.phoneNumbers!, ...source.phoneNumbers!],
      addresses: [...target.addresses!, ...source.addresses!],
    });
    expect(write.requestBody).not.toHaveProperty("names");
    expect(write.requestBody).not.toHaveProperty("memberships");
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("keeps target primary fields and email display names without copying source primary flags", async () => {
    const { service, updateContact } = mockMerge({
      "people/target": { ...target, emailAddresses: [{
        value: "first@example.com", displayName: "First account", metadata: { sourcePrimary: true, verified: true },
      }] },
      "people/source": { ...source, emailAddresses: [{
        value: "third@example.com", displayName: "Third account", metadata: { sourcePrimary: true },
      }] },
    });

    await service.mergeContacts(["source"], "target", { dryRun: false });
    const emails = updateContact.mock.calls[0]?.[0].requestBody.emailAddresses;
    expect(emails).toMatchObject([
      { value: "first@example.com", displayName: "First account", metadata: { sourcePrimary: true } },
      { value: "third@example.com", displayName: "Third account" },
    ]);
    expect(emails?.[0]?.metadata).not.toHaveProperty("verified");
    expect(emails?.[1]).not.toHaveProperty("metadata");
  });

  it("rejects identical inputs and different inputs resolving to the same card", async () => {
    const stubs = mockMerge({ "people/target": target, "people/alias": target });
    const sameInput = await stubs.service.mergeContacts(["people/target"], "target").catch((error: unknown) => error);
    expect(String(sameInput)).toContain("distinct source contact");
    expect(stubs.get).not.toHaveBeenCalled();

    const sameRecord = await stubs.service.mergeContacts(["alias"], "target").catch((error: unknown) => error);
    expect(String(sameRecord)).toContain("resolve to distinct contacts");
    expect(stubs.get).toHaveBeenCalledTimes(2);
    expect(stubs.updateContact).not.toHaveBeenCalled();
  });

  it("stops before writing when the reviewed version changed or the source version is missing", async () => {
    const current = mockMerge();
    const stale = await current.service.mergeContacts(["source"], "target", { dryRun: false, ifMatch: "older-version" })
      .catch((error: unknown) => error);
    expect(String(stale)).toContain("Target version does not match");
    expect(current.updateContact).not.toHaveBeenCalled();

    const noVersion = mockMerge({
      "people/target": { ...target, metadata: { sources: [{ type: "CONTACT", id: "target-source" }] } },
      "people/source": source,
    });
    const missing = await noVersion.service.mergeContacts(["source"], "target", { dryRun: false })
      .catch((error: unknown) => error);
    expect(String(missing)).toContain("versioned Google contact source");
    expect(noVersion.updateContact).not.toHaveBeenCalled();
    expect(noVersion.deleteContact).not.toHaveBeenCalled();
    expect(noVersion.batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("avoids a write when the target already contains all source values", async () => {
    const { service, updateContact, deleteContact, batchDeleteContacts } = mockMerge({
      "people/target": target,
      "people/source": { ...target, resourceName: "people/source" },
    });
    const result = await service.mergeContacts(["source"], "target", { dryRun: false });
    expect(result).toMatchObject({ updatePersonFields: "", additions: {}, mergedContact: target });
    expect(updateContact).not.toHaveBeenCalled();
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("keeps both cards when Google rejects the target write", async () => {
    const { service, updateContact, deleteContact, batchDeleteContacts } = mockMerge();
    updateContact.mockRejectedValueOnce(new Error("target write rejected"));
    const error = await service.mergeContacts(["source"], "target", { dryRun: false }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(updateContact).toHaveBeenCalledTimes(1);
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });
});
