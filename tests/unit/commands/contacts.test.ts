/**
 * Unit tests for handleContactsCommand re-auth retry logic.
 *
 * When a Contacts API call fails with ScopeInsufficientError, handleContactsCommand
 * must: (1) preserve the stored token, (2) create a fresh service via the factory,
 * and (3) retry the command. All other errors must route through fatalExit (logServiceError
 * + process.exit(1)) rather than propagating as thrown exceptions.
 *
 * Note: contacts "stats" calls process.exit(0) on success. The exit spy is
 * installed in beforeEach to prevent the test process from terminating.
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
  let processExitSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    deleteTokenCalls = [];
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
    // Prevent contacts/getStats from terminating the test process.
    processExitSpy = spyOn(process, "exit").mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    TokenStore.getInstance = originalGetInstance;
    consoleLogSpy.mockRestore();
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
      processExitSpy.mockClear();
      const factory = () => ({ initialize: async () => {}, [method]: async () => result }) as unknown as ContactsService;
      await handleContactsCommand(command, ["--format", "json"], "default", factory);
      expect(consoleLogSpy.mock.calls).toEqual([[JSON.stringify(result, null, 2)]]);
      expect(processExitSpy).toHaveBeenCalledTimes(1);
    }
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
