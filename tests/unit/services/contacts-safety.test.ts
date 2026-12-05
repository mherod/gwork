import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { ContactsService } from "../../../src/services/contacts-service.ts";
import type { Person, PersonResponse } from "../../../src/types/google-apis.ts";

const personFields = "names,emailAddresses,phoneNumbers,addresses,metadata,photos";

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

interface UpdatePhotoRequest {
  resourceName: string;
  requestBody: { photoBytes: string; personFields: string; sources: string[] };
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
  const updateContactPhoto = mock(({ resourceName }: UpdatePhotoRequest) => Promise.resolve({
    data: {
      person: {
        ...people[resourceName],
        resourceName,
        etag: "updated-photo-version",
        photos: [{ url: "https://lh3.googleusercontent.com/contacts/updated-photo", default: false,
          metadata: { source: { type: "CONTACT" } } }],
      },
    },
  }));
  const deleteContact = mock(() => Promise.resolve());
  const batchDeleteContacts = mock(() => Promise.resolve());
  const service = Object.assign(mockService({ get, updateContact, updateContactPhoto }), { deleteContact, batchDeleteContacts });
  return { service, get, updateContact, updateContactPhoto, deleteContact, batchDeleteContacts };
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

describe("contact merge photo choices", () => {
  const targetUrl = "https://lh3.googleusercontent.com/contacts/target-photo=s100";
  const sourceUrl = "https://lh3.googleusercontent.com/contacts/source-photo=s100";
  const sourceImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH3cAAAAASUVORK5CYII=";
  const targetPhoto = { url: targetUrl, default: false, metadata: { source: { type: "CONTACT" } } };
  const sourcePhoto = { url: sourceUrl, default: false, metadata: { source: { type: "CONTACT" } } };
  const targetWithPhoto = { ...target, names: [{ displayName: "Taylor" }], photos: [targetPhoto] };
  const sourceWithPhoto = { ...source, etag: "source-person-version", names: [{ displayName: "Alex" }],
    metadata: { sources: [{ type: "CONTACT", id: "source", etag: "source-contact-version" }] }, photos: [sourcePhoto] };
  const sourceWithSameDetails = { ...sourceWithPhoto, emailAddresses: target.emailAddresses,
    phoneNumbers: target.phoneNumbers, addresses: target.addresses };
  let fetchPhoto: ReturnType<typeof spyOn>;

  beforeEach(() => {
    fetchPhoto = spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response(
      Uint8Array.from(Buffer.from(sourceImage, "base64")),
      { headers: { "content-type": "image/png" } },
    )));
  });

  afterEach(() => {
    fetchPhoto.mockRestore();
  });

  it("shows conflicting custom photos and their card identities without downloading or writing", async () => {
    const { service, updateContact, updateContactPhoto } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": sourceWithPhoto,
    });

    const result = await service.mergeContacts(["source"], "target");

    expect(result.photo).toMatchObject({
      conflict: true,
      requiresChoice: true,
      action: "choose",
      candidates: [
        { resourceName: "people/target", displayName: "Taylor", role: "target" },
        { resourceName: "people/source", displayName: "Alex", role: "source" },
      ],
    });
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).not.toHaveBeenCalled();
  });

  it("rejects a confirmed conflict without a choice and rejects a choice outside the selected cards", async () => {
    const { service, updateContact, updateContactPhoto } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": sourceWithPhoto,
    });

    const missingChoice = await service.mergeContacts(["source"], "target", { dryRun: false })
      .catch((error: unknown) => error);
    const invalidChoice = await service.mergeContacts(["source"], "target", {
      dryRun: false, keepPhoto: "people/other",
    }).catch((error: unknown) => error);

    expect(String(missingChoice)).toContain("--keep-photo");
    expect(String(invalidChoice)).toContain("--keep-photo");

    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).not.toHaveBeenCalled();
  });

  it("keeps the target photo when explicitly chosen and patches only contact details", async () => {
    const { service, updateContact, updateContactPhoto, deleteContact, batchDeleteContacts } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": sourceWithPhoto,
    });

    const result = await service.mergeContacts(["source"], "target", { dryRun: false, keepPhoto: "target" });

    expect(result.photo).toMatchObject({
      conflict: true, requiresChoice: false, selectedResourceName: "people/target", action: "keep",
    });
    expect(updateContact).toHaveBeenCalledTimes(1);
    expect(updateContact.mock.calls[0]?.[0].requestBody).not.toHaveProperty("photos");
    expect(updateContactPhoto).not.toHaveBeenCalled();
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("copies the chosen source photo into the target even when there are no details to add", async () => {
    const { service, updateContact, updateContactPhoto, deleteContact, batchDeleteContacts } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": sourceWithSameDetails,
    });

    const result = await service.mergeContacts(["source"], "target", { dryRun: false, keepPhoto: "people/source" });

    expect(result.photo).toMatchObject({
      conflict: true, requiresChoice: false, selectedResourceName: "people/source", action: "copy",
    });
    expect(result.updatePersonFields).toBe("");
    expect(result.mergedContact?.photos?.[0]?.url).toContain("updated-photo");
    expect(fetchPhoto).toHaveBeenCalledTimes(1);
    const [requestedUrl, options] = fetchPhoto.mock.calls[0]!;
    expect(String(requestedUrl)).toStartWith("https://lh3.googleusercontent.com/contacts/source-photo");
    expect(options).toMatchObject({ redirect: "error" });
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).toHaveBeenCalledWith({
      resourceName: "people/target",
      requestBody: { photoBytes: sourceImage, personFields, sources: ["READ_SOURCE_TYPE_CONTACT"] },
    });
    expect(deleteContact).not.toHaveBeenCalled();
    expect(batchDeleteContacts).not.toHaveBeenCalled();
  });

  it("downloads the photo before writing and sends target updates sequentially", async () => {
    const cards: Record<string, Person> = { "people/target": targetWithPhoto, "people/source": sourceWithPhoto };
    const { service, updateContact, updateContactPhoto } = mockMerge(cards);
    const order: string[] = [];
    fetchPhoto.mockImplementationOnce(() => {
      order.push("download");
      return Promise.resolve(new Response(Uint8Array.from(Buffer.from(sourceImage, "base64")), {
        headers: { "content-type": "image/png" },
      }));
    });
    updateContact.mockImplementationOnce(({ resourceName, requestBody }) => {
      order.push("details");
      const updated = { ...cards[resourceName], ...requestBody, resourceName, etag: "updated-details-version" };
      cards[resourceName] = updated;
      return Promise.resolve({ data: updated });
    });
    updateContactPhoto.mockImplementationOnce(({ resourceName }) => {
      order.push("photo");
      const photo = { ...sourcePhoto, url: "https://lh3.googleusercontent.com/contacts/copied-photo" };
      return Promise.resolve({ data: { person: { ...cards[resourceName], resourceName,
        etag: "updated-photo-version", photos: [photo] } } });
    });

    await service.mergeContacts(["source"], "target", { dryRun: false, keepPhoto: "source" });

    expect(order).toEqual(["download", "details", "photo"]);
    expect(updateContact.mock.calls[0]?.[0].resourceName).toBe("people/target");
    expect(updateContactPhoto.mock.calls[0]?.[0].resourceName).toBe("people/target");
    expect(cards["people/source"]).toBe(sourceWithPhoto);
  });

  for (const card of ["target", "source"] as const) {
    it(`stops before copying when the ${card} photo changes during the download`, async () => {
      const resourceName = `people/${card}`;
      const cards: Record<string, Person> = { "people/target": targetWithPhoto, "people/source": sourceWithSameDetails };
      const { service, updateContact, updateContactPhoto } = mockMerge(cards);
      fetchPhoto.mockImplementationOnce(() => {
        cards[resourceName] = { ...cards[resourceName], photos: [{
          ...sourcePhoto, url: "https://lh3.googleusercontent.com/contacts/newer-photo",
        }] };
        return Promise.resolve(new Response(Uint8Array.from(Buffer.from(sourceImage, "base64")), {
          headers: { "content-type": "image/png" },
        }));
      });

      const failure = await service.mergeContacts(["source"], "target", {
        dryRun: false, keepPhoto: "source",
      }).catch((error: unknown) => error);

      expect(String(failure)).toContain("changed during the merge");
      expect(updateContact).not.toHaveBeenCalled();
      expect(updateContactPhoto).not.toHaveBeenCalled();
    });
  }

  it("ignores default and profile images and recognises equivalent saved photo renditions", async () => {
    const { service, updateContact, updateContactPhoto } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": {
        ...sourceWithPhoto,
        photos: [
          { ...sourcePhoto, default: true },
          { ...sourcePhoto, metadata: { source: { type: "PROFILE" } } },
          { ...targetPhoto, url: "https://lh3.googleusercontent.com/contacts/target-photo=s720" },
        ],
      },
    });

    const result = await service.mergeContacts(["source"], "target");

    expect(result.photo).toMatchObject({ conflict: false, requiresChoice: false, action: "keep" });
    expect(result.photo.candidates.map((candidate) => candidate.resourceName)).toEqual(["people/target", "people/source"]);
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).not.toHaveBeenCalled();
  });

  it("rejects a selected photo from an unfamiliar host before any writes", async () => {
    const { service, updateContact, updateContactPhoto } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": { ...sourceWithPhoto, photos: [{ ...sourcePhoto, url: "https://example.com/contacts/source-photo" }] },
    });

    const error = await service.mergeContacts(["source"], "target", {
      dryRun: false, keepPhoto: "source",
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).not.toHaveBeenCalled();
  });

  it("rejects an oversized source photo before writing even when details could be copied", async () => {
    const { service, updateContact, updateContactPhoto } = mockMerge({
      "people/target": targetWithPhoto,
      "people/source": sourceWithPhoto,
    });
    fetchPhoto.mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      headers: { "content-type": "image/png", "content-length": "1000000000" },
    }));

    const error = await service.mergeContacts(["source"], "target", {
      dryRun: false, keepPhoto: "source",
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(fetchPhoto).toHaveBeenCalledTimes(1);
    expect(updateContact).not.toHaveBeenCalled();
    expect(updateContactPhoto).not.toHaveBeenCalled();
  });
});
