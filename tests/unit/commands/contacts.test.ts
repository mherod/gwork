/**
 * Unit tests for handleContactsCommand re-auth retry logic.
 *
 * When a Contacts API call fails with ScopeInsufficientError, handleContactsCommand
 * must: (1) preserve the stored token, (2) create a fresh service via the factory,
 * and (3) retry the command. All other errors must route through fatalExit (logServiceError
 * + process.exit(1)) rather than propagating as thrown exceptions.
 *
 * Some contact commands call process.exit on completion. The exit spy keeps
 * those calls from terminating the test process.
 */

import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { ScopeInsufficientError, ServiceError } from "../../../src/services/errors.ts";
import { TokenStore } from "../../../src/services/token-store.ts";
import type { ContactsService } from "../../../src/services/contacts-service.ts";

// Hoist module mocks so they take effect before handleContactsCommand is imported.
void mock.module("ora", () => ({
  default: () => ({ start: () => ({ stop: () => {}, succeed: () => {}, fail: () => {} }) }),
}));

const logServiceErrorCalls: unknown[] = [];
void mock.module("../../../src/utils/command-error-handler.ts", () => ({
  logServiceError: (err: unknown) => { logServiceErrorCalls.push(err); },
  handleServiceError: (err: unknown): never => {
    logServiceErrorCalls.push(err);
    process.exit(1);
    return undefined as never;
  },
}));

import { handleContactsCommand } from "../../../src/commands/contacts.ts";
import { logger } from "../../../src/utils/logger.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Builds a serviceFactory that tracks how many times it has been called.
 * The first service created throws ScopeInsufficientError when throwOnFirst=true;
 * subsequent services return empty contacts and groups lists.
 */
function makeStatsFactory(throwOnFirst: boolean) {
  let callCount = 0;
  const factory = (_acc: string): ContactsService => {
    callCount++;
    const thisCall = callCount;
    return {
      initialize: async () => {},
      listAllContacts: async () => {
        if (throwOnFirst && thisCall === 1) {
          throw new ScopeInsufficientError("list contacts");
        }
        return [];
      },
      getContactGroups: async () => [],
    } as unknown as ContactsService;
  };
  return { factory, getCallCount: () => callCount };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("handleContactsCommand re-auth retry", () => {
  let originalGetInstance: typeof TokenStore.getInstance;
  let deleteTokenCalls: [string, string][];
  let consoleLogSpy: ReturnType<typeof spyOn>;
  let stdout: string[];
  let stdoutWriteSpy: ReturnType<typeof spyOn>;
  let processExitSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    deleteTokenCalls = [];
    stdout = [];
    logServiceErrorCalls.length = 0;
    originalGetInstance = TokenStore.getInstance;
    TokenStore.getInstance = () =>
      ({
        deleteToken: (svc: string, acc: string) => {
          deleteTokenCalls.push([svc, acc]);
          return true;
        },
      }) as unknown as TokenStore;
    consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    stdoutWriteSpy = spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
      stdout.push(String(chunk));
      if (typeof callback === "function") callback();
      return true;
    });
    // Prevent contacts/getStats from terminating the test process.
    processExitSpy = spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    TokenStore.getInstance = originalGetInstance;
    consoleLogSpy.mockRestore();
    stdoutWriteSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  it("creates a fresh service (factory called twice) when ScopeInsufficientError is thrown", async () => {
    const { factory, getCallCount } = makeStatsFactory(true);
    await handleContactsCommand("stats", [], "default", factory);
    expect(getCallCount()).toBe(2);
  });

  it("retains the stored token before retrying", async () => {
    const { factory } = makeStatsFactory(true);
    await handleContactsCommand("stats", [], "work", factory);
    expect(deleteTokenCalls).toEqual([]);
  });

  it("uses the requested account for the fresh service", async () => {
    const { factory } = makeStatsFactory(true);
    const create = mock(factory);
    await handleContactsCommand("stats", [], "personal", create);
    expect(create.mock.calls).toEqual([["personal"], ["personal"]]);
  });

  it("succeeds after the retry when the second service call works", async () => {
    const { factory } = makeStatsFactory(true);
    const result = await handleContactsCommand("stats", [], "default", factory);
    expect(result).toBeUndefined();
  });

  it("calls logServiceError and exits for non-scope non-auth errors", async () => {
    let callCount = 0;
    const factory = (_acc: string): ContactsService => {
      callCount++;
      return {
        initialize: async () => {},
        listAllContacts: async () => {
          throw new ServiceError("quota exceeded", "RATE_LIMIT", 429);
        },
        getContactGroups: async () => [],
      } as unknown as ContactsService;
    };

    let exitCode: unknown;
    const exitSpy = spyOn(process, "exit").mockImplementation((code) => {
      exitCode = code;
      return undefined as never;
    });

    await handleContactsCommand("stats", [], "default", factory);

    expect(logServiceErrorCalls).toHaveLength(1);
    expect(logServiceErrorCalls[0]).toBeInstanceOf(ServiceError);
    expect(exitCode).toBe(1);
    expect(callCount).toBe(1);
    expect(deleteTokenCalls).toHaveLength(0);
    exitSpy.mockRestore();
  });

  it("does not call deleteToken when there is no error", async () => {
    const { factory } = makeStatsFactory(false);
    await handleContactsCommand("stats", [], "default", factory);
    expect(deleteTokenCalls).toHaveLength(0);
  });

  it("requires old values and confirmation before calling the guarded update service", async () => {
    const update = mock(async () => ({ resourceName: "people/123" }));
    const factory = () => ({ initialize: async () => {}, updateContactFields: update }) as unknown as ContactsService;
    await handleContactsCommand("update", ["people/123", "--phone", "456", "--confirm"], "default", factory);
    await handleContactsCommand("update", ["people/123", "--old-phone", "123", "--phone", "456"], "default", factory);
    expect(update).not.toHaveBeenCalled();
    await handleContactsCommand("update", ["people/123", "--old-phone", "123", "--phone", "456", "--confirm"], "default", factory);
    expect(update).toHaveBeenCalledWith("people/123", [{ field: "phone", oldValue: "123", newValue: "456" }], undefined);
  });

  it("previews without confirmation or writing, and emits only JSON on stdout", async () => {
    const update = mock(async () => ({}));
    const result = { dryRun: true, resourceName: "people/123", etag: "v1", changes: [], updatePersonFields: "phoneNumbers" };
    const preview = mock(async () => result);
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const config = logger.getConfig();
    try {
      const factory = () => ({ initialize: async () => { logger.info("Using saved token"); },
        previewContactUpdate: preview, updateContactFields: update }) as unknown as ContactsService;
      await handleContactsCommand("update", ["people/123", "--old-phone", "123", "--phone", "456", "--dry-run", "--if-match", "v1", "--format", "json"], "default", factory);
      expect(update).not.toHaveBeenCalled();
      expect(preview).toHaveBeenCalledWith("people/123", [{ field: "phone", oldValue: "123", newValue: "456" }], "v1");
      expect(consoleLogSpy.mock.calls).toEqual([[JSON.stringify(result, null, 2)]]);
      expect(stderr).toHaveBeenCalledWith("Using saved token");
      expect(logger.getConfig()).toEqual(config);
    } finally { stderr.mockRestore(); }
  });

  it("returns JSON for empty search results", async () => {
    const factory = () => ({ initialize: async () => {}, searchContacts: async () => [] }) as unknown as ContactsService;
    await handleContactsCommand("search", ["missing", "--format", "json"], "default", factory);
    expect(consoleLogSpy.mock.calls).toEqual([["[]"]]);
    expect(processExitSpy).toHaveBeenCalledTimes(1);
  });

  it("emits one JSON result for empty lists and analysis reports", async () => {
    const cases: [string, string, unknown][] = [
      ["list", "listContacts", []], ["groups", "getContactGroups", []],
      ["duplicates", "findDuplicates", { totalDuplicates: 0, totalContacts: 0 }],
      ["find-missing-names", "findContactsWithMissingNames", { contactsWithIssues: 0 }],
      ["analyze-generic-names", "findContactsWithGenericNames", { contactsWithGenericNames: 0 }],
      ["analyze-imported", "analyzeImportedContacts", { importedContacts: 0 }],
      ["detect-marketing", "detectMarketingContacts", { marketingContacts: 0 }],
    ];
    for (const [command, method, result] of cases) {
      consoleLogSpy.mockClear();
      stdout.length = 0;
      processExitSpy.mockClear();
      const factory = () => ({ initialize: async () => {}, [method]: async () => result }) as unknown as ContactsService;
      await handleContactsCommand(command, ["--format", "json"], "default", factory);
      const piped = ["list", "duplicates"].includes(command);
      if (piped) expect(stdout).toEqual([JSON.stringify(result, null, 2) + "\n"]);
      else expect(consoleLogSpy.mock.calls).toEqual([[JSON.stringify(result, null, 2)]]);
      expect(processExitSpy).toHaveBeenCalledTimes(["list", "duplicates"].includes(command) ? 0 : 1);
    }
  });

  it("pages full and saved lists while retaining the original bounded list by default", async () => {
    const listContacts = mock(async () => []);
    const listAllContacts = mock(async () => []);
    const factory = () => ({
      initialize: async () => {}, listContacts, listAllContacts,
    }) as unknown as ContactsService;

    await handleContactsCommand("list", ["-f", "json"], "default", factory);
    await handleContactsCommand("list", ["--all", "--scope", "saved", "-f", "json"], "default", factory);
    await handleContactsCommand("list", ["-n", "1500", "-f", "json"], "default", factory);
    await handleContactsCommand("list", ["--all", "-n", "20"], "default", factory);
    await handleContactsCommand("list", ["--scope", "other"], "default", factory);

    expect(listContacts.mock.calls).toEqual([[{ pageSize: 50 }]]);
    expect(listAllContacts.mock.calls).toEqual([
      [undefined, { maxResults: undefined, savedOnly: true }],
      [undefined, { maxResults: 1500, savedOnly: false }],
    ]);
    expect(processExitSpy.mock.calls.map(([code]) => code)).toEqual([1, 1]);
  });

  it("reports the main-list count separately and excludes default photos and blank values", async () => {
    const membership = { contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } };
    const factory = () => ({
      initialize: async () => {},
      listAllContacts: async () => [
        { memberships: [membership], emailAddresses: [{ value: "person@example.com" }], photos: [{ default: true, url: "https://example.com/avatar" }] },
        { memberships: [membership], phoneNumbers: [{ value: " " }] },
        { phoneNumbers: [{ value: "+441234567890" }], nicknames: [{ value: "Sam" }], photos: [{ url: "https://example.com/photo" }] },
      ],
      getContactGroups: async () => [],
    }) as unknown as ContactsService;

    await handleContactsCommand("stats", ["--format", "json"], "default", factory);
    expect(JSON.parse(stdout[0]!)).toEqual({
      totalContacts: 3, savedContacts: 2, contactsOutsideMainList: 1, totalGroups: 0,
      contactsWithEmails: 1, contactsWithPhones: 1, contactsWithPhotos: 1,
      contactsWithoutEmailOrPhone: 1, contactsWithDetailsButNoIdentity: 1,
    });
  });

  it("previews selected merges by default and requires confirmation for a copy", async () => {
    const mergeContacts = mock(async () => ({
      additions: {}, target: "people/c1", sources: ["people/c2"],
      photo: { conflict: false, requiresChoice: false, candidates: [], action: "keep" },
    }));
    const factory = () => ({ initialize: async () => {}, mergeContacts }) as unknown as ContactsService;
    await handleContactsCommand("merge", ["people/c1", "people/c2", "-f", "json"], "default", factory);
    await handleContactsCommand("merge", ["people/c1", "people/c2", "--confirm", "--if-match", "v1", "-f", "json"], "default", factory);
    await handleContactsCommand("merge", ["people/c1", "people/c2", "--confirm", "--dry-run"], "default", factory);
    await handleContactsCommand("merge", ["people/c1", "people/c2", "--confirm", "--format", "typo"], "default", factory);
    expect(mergeContacts.mock.calls).toEqual([
      [["people/c2"], "people/c1", { dryRun: true, ifMatch: undefined }],
      [["people/c2"], "people/c1", { dryRun: false, ifMatch: "v1" }],
    ]);
    expect(processExitSpy.mock.calls.map(([code]) => code)).toEqual([1, 1]);
  });

  it("lists photo choices in merge previews in both formats", async () => {
    const preview = {
      additions: {}, target: "people/c1", sources: ["people/c2"],
      photo: {
        conflict: true, requiresChoice: true, action: "choose",
        candidates: [
          { resourceName: "people/c1", displayName: "Target contact", role: "target" },
          { resourceName: "people/c2", displayName: "Source contact", role: "source" },
        ],
      },
    };
    const mergeContacts = mock(async () => preview);
    const factory = () => ({ initialize: async () => {}, mergeContacts }) as unknown as ContactsService;

    await handleContactsCommand("merge", ["people/c1", "people/c2"], "default", factory);
    expect(consoleLogSpy.mock.calls.flat()).toEqual(expect.arrayContaining([
      "These contacts have different saved photos.",
      "  Target Target contact (people/c1)",
      "  Source Source contact (people/c2)",
      "Choose a photo with --keep-photo <contact-id> before confirming the merge.",
    ]));

    await handleContactsCommand("merge", ["people/c1", "people/c2", "--format", "json"], "default", factory);
    expect(JSON.parse(stdout[0]!)).toEqual(preview);
  });

  it("passes full and short photo IDs and reports a photo-only copy", async () => {
    const mergeContacts = mock(async () => ({
      additions: {}, target: "people/c1", sources: ["people/c2"],
      photo: {
        conflict: false, requiresChoice: false, action: "copy", selectedResourceName: "people/c2", candidates: [],
      },
    }));
    const factory = () => ({ initialize: async () => {}, mergeContacts }) as unknown as ContactsService;

    await handleContactsCommand("merge", ["people/c1", "people/c2", "--keep-photo", "c2"], "default", factory);
    expect(consoleLogSpy.mock.calls.flat()).toContain("Photo to copy from people/c2");

    await handleContactsCommand("merge", ["people/c1", "people/c2", "--confirm", "--keep-photo", "people/c2"], "default", factory);
    expect(consoleLogSpy.mock.calls.flat()).toContain("Photo copied from people/c2");
    expect(mergeContacts.mock.calls).toEqual([
      [["people/c2"], "people/c1", { dryRun: true, ifMatch: undefined, keepPhoto: "c2" }],
      [["people/c2"], "people/c1", { dryRun: false, ifMatch: undefined, keepPhoto: "people/c2" }],
    ]);
  });

  it("rejects a blank photo ID before invoking the merge service", async () => {
    const mergeContacts = mock(async () => ({}));
    const factory = () => ({ initialize: async () => {}, mergeContacts }) as unknown as ContactsService;

    await handleContactsCommand("merge", ["people/c1", "people/c2", "--confirm", "--keep-photo", "  "], "default", factory);
    expect(mergeContacts).not.toHaveBeenCalled();
    expect(logServiceErrorCalls[0]).toMatchObject({ message: "Supply a contact ID for --keep-photo" });
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it("keeps automatically detected candidates read-only in both output formats", async () => {
    const findDuplicates = mock(async () => ({ duplicates: [], totalDuplicates: 0, totalContacts: 1700 }));
    const detectMarketingContacts = mock(async () => ({ contacts: [], marketingContacts: 0 }));
    const factory = () => ({
      initialize: async () => {}, findDuplicates, detectMarketingContacts,
    }) as unknown as ContactsService;
    await handleContactsCommand("auto-merge", ["--dry-run", "-f", "json"], "default", factory);
    for (const format of ["table", "json"]) {
      await handleContactsCommand("auto-merge", ["--confirm", "-f", format], "default", factory);
      await handleContactsCommand("detect-marketing", ["--cleanup", "--confirm", "-f", format], "default", factory);
      await handleContactsCommand("detect-marketing", ["--delete", "--confirm", "-f", format], "default", factory);
    }
    expect(findDuplicates.mock.calls).toEqual([[{ criteria: undefined, threshold: undefined, maxResults: undefined }]]);
    expect(detectMarketingContacts).not.toHaveBeenCalled();
    expect(processExitSpy.mock.calls.map(([code]) => code)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("passes if-match to real updates and emits the returned contact as JSON", async () => {
    const result = { resourceName: "people/123", etag: "v2" };
    const update = mock(async () => result);
    const factory = () => ({ initialize: async () => {}, updateContactFields: update }) as unknown as ContactsService;
    await handleContactsCommand("update", ["people/123", "--old-phone", "123", "--phone", "456", "--if-match", "v1", "--confirm", "--format", "json"], "default", factory);
    expect(update).toHaveBeenCalledWith("people/123", [{ field: "phone", oldValue: "123", newValue: "456" }], "v1");
    expect(consoleLogSpy.mock.calls).toEqual([[JSON.stringify(result, null, 2)]]);
  });

  it("calls fatalExit when the re-auth retry also fails (max-attempt guard)", async () => {
    let callCount = 0;
    const factory = (_acc: string): ContactsService => {
      callCount++;
      return {
        initialize: async () => {},
        listAllContacts: async () => { throw new ScopeInsufficientError("contacts stats"); },
        getContactGroups: async () => { throw new ScopeInsufficientError("contacts stats"); },
      } as unknown as ContactsService;
    };

    let exitCode: unknown;
    const exitSpy = spyOn(process, "exit").mockImplementation((code) => {
      exitCode = code;
      return undefined as never;
    });

    await handleContactsCommand("stats", [], "default", factory);

    expect(logServiceErrorCalls).toHaveLength(1);
    expect(exitCode).toBe(1);
    expect(callCount).toBe(2); // first attempt + one re-auth retry, no more
    exitSpy.mockRestore();
  });
});

it("flushes a full contact list as valid JSON when stdout is piped", async () => {
  const commandModule = new URL("../../../src/commands/contacts.ts", import.meta.url).href;
  const script = `
    import { handleContactsCommand } from ${JSON.stringify(commandModule)};
    const contacts = Array.from({ length: 1500 }, (_, i) => ({
      resourceName: "people/contact" + i, biographies: [{ value: "a".repeat(2048) }]
    }));
    await handleContactsCommand("list", ["--all", "--format", "json"], "default", () => ({
      initialize: async () => {},
      listAllContacts: async () => contacts,
    }));
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  expect(proc.exitCode).toBe(0);
  expect(stderr).toContain("Found 1500 contact(s)");
  const rows = JSON.parse(stdout);
  expect(rows).toHaveLength(1500);
  expect(rows[1499].resourceName).toBe("people/contact1499");
});

// ---------------------------------------------------------------------------
// Regression: stats must not request a page larger than the API allows
// ---------------------------------------------------------------------------

describe("handleContactsCommand stats paging", () => {
  let originalGetInstance: typeof TokenStore.getInstance;
  let consoleLogSpy: ReturnType<typeof spyOn>;
  let processExitSpy: ReturnType<typeof spyOn>;
  let logged: string[];

  beforeEach(() => {
    logged = [];
    logServiceErrorCalls.length = 0;
    originalGetInstance = TokenStore.getInstance;
    TokenStore.getInstance = () =>
      ({ deleteToken: () => true }) as unknown as TokenStore;
    consoleLogSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.join(" "));
    });
    processExitSpy = spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    TokenStore.getInstance = originalGetInstance;
    consoleLogSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  it("collects every contact via listAllContacts rather than one oversized page", async () => {
    // Regression: stats called listContacts({ pageSize: 10000 }), which the
    // service rejects (`pageSize` is capped), so the command always failed
    // with "Validation error for pageSize: Must be between 1 and 2000".
    const listContactsCalls: unknown[] = [];
    let listAllCalled = false;
    const factory = (_acc: string): ContactsService =>
      ({
        initialize: async () => {},
        listContacts: async (options: unknown) => {
          listContactsCalls.push(options);
          return [];
        },
        listAllContacts: async () => {
          listAllCalled = true;
          return [
            { emailAddresses: [{ value: "a@example.com" }] },
            { phoneNumbers: [{ value: "123" }] },
          ];
        },
        getContactGroups: async () => [{ name: "Friends" }],
      }) as unknown as ContactsService;

    await handleContactsCommand("stats", [], "default", factory);

    expect(listAllCalled).toBe(true);
    expect(listContactsCalls).toHaveLength(0);
    const output = logged.join("\n");
    expect(output).toContain("Total Contacts: 2");
    expect(output).toContain("Total Groups: 1");
  });
});
