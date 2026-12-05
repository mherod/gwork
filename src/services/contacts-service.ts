/**
 * Google Contacts (People API) service wrapper.
 * Provides methods for managing contacts, contact groups, duplicate detection,
 * data quality analysis, and marketing contact detection.
 */

import { google } from "googleapis";
import { BaseService } from "./base-service.ts";
import { handleGoogleApiError } from "./error-handler.ts";
import { withRetry } from "./retry.ts";
import {
  validateEmail,
  validatePageSize,
  validateResourceId,
} from "./validators.ts";
import { ContactMatcher } from "./contact-matcher.ts";
import { buildContactMerge } from "./contact-merge.ts";
import { downloadContactMergePhoto, planContactMergePhoto, savedContactPhoto } from "./contact-merge-photo.ts";
import { ContactAnalyzer } from "./contact-analyzer.ts";
import { ContactGroupManager } from "./contact-group-manager.ts";
import type {
  PeopleClient,
  Person,
  ContactGroup,
  ListContactsOptions,
  SearchContactsOptions,
  CreateContactOptions,
} from "../types/google-apis.ts";
import type { people_v1 } from "googleapis";
import { buildContactUpdate } from "./contact-update.ts";
import type { ContactFieldChange } from "./contact-update.ts";
import { ArgumentError, ServiceError } from "./errors.ts";

export interface ContactsServiceDeps {
  matcher?: ContactMatcher;
  analyzer?: ContactAnalyzer;
}

/** Maximum `pageSize` the People API accepts for people.connections.list. */
export const CONTACTS_MAX_PAGE_SIZE = 1000;

export function isSavedContact(person: Person): boolean {
  return person.memberships?.some((membership) =>
    membership.contactGroupMembership?.contactGroupResourceName === "contactGroups/myContacts"
  ) ?? false;
}

export class ContactsService extends BaseService {
  private people: PeopleClient | null = null;

  private readonly DEFAULT_PERSON_FIELDS = [
    "names",
    "emailAddresses",
    "phoneNumbers",
    "addresses",
    "organizations",
    "photos",
    "birthdays",
    "relations",
    "metadata",
    "memberships",
    "nicknames",
  ].join(",");

  /** Minimal fields needed for duplicate detection — avoids fetching unused field groups. */
  private readonly DUPLICATE_DETECTION_FIELDS = "names,emailAddresses,phoneNumbers,metadata";

  // Composed service instances
  private matcher: ContactMatcher | null = null;
  private analyzer: ContactAnalyzer | null = null;
  private groupManager: ContactGroupManager | null = null;

  private readonly deps: ContactsServiceDeps;

  constructor(account = "default", deps: ContactsServiceDeps = {}) {
    super(
      "Contacts",
      [
        "https://www.googleapis.com/auth/contacts",
        "https://www.googleapis.com/auth/contacts.readonly",
        "https://www.googleapis.com/auth/contacts.other.readonly",
      ],
      account
    );
    this.deps = deps;
  }

  /**
   * Initialize the service: authenticate and set up People API client.
   * Overrides BaseService.initialize() to initialize the people client.
   *
   * @throws {InitializationError} If credentials missing or authentication fails
   */
  override async initialize(forceReauth = false): Promise<void> {
    await super.initialize(forceReauth);
    this.ensureInitialized();
    // Initialize People API client - auth is guaranteed non-null after ensureInitialized()
    this.people = google.people({ version: "v1", auth: this.getAuth() });

    // Use injected deps when provided, fall back to default implementations
    this.matcher = this.deps.matcher ?? new ContactMatcher();
    this.analyzer = this.deps.analyzer ?? new ContactAnalyzer();
    this.groupManager = new ContactGroupManager(this.people, (rn) => this.getContact(rn));
  }

  /**
   * Parses resource name, adding "people/" prefix if missing.
   *
   * @param input - Resource name (with or without prefix)
   * @returns Full resource name with "people/" prefix
   */
  private parseResourceName(input: string): string {
    return input.startsWith("people/") ? input : `people/${input}`;
  }

  // ============= CORE CONTACT OPERATIONS =============

  /**
   * Lists contacts with optional pagination and sorting.
   *
   * @param options - Optional parameters
   * @param options.pageSize - Number of contacts per page (1-2000, default: 50)
   * @param options.pageToken - Token for fetching next page
   * @param options.sortOrder - Sort order: "LAST_NAME_ASCENDING" (default) or "FIRST_NAME_ASCENDING"
   *
   * @returns Array of Person objects
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {ValidationError} If pageSize is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const contacts = new ContactsService();
   * await contacts.initialize();
   *
   * // Get first page
   * const firstPage = await contacts.listContacts({ pageSize: 100 });
   *
   * // Get next page
   * const nextPage = await contacts.listContacts({
   *   pageSize: 100,
   *   pageToken: result.nextPageToken
   * });
   * ```
   */
  async listContacts(options: ListContactsOptions = {}): Promise<Person[]> {
    await this.initialize();
    this.ensureInitialized();

    const { pageSize = 50, pageToken = null, sortOrder = "LAST_NAME_ASCENDING", personFields } = options;

    validatePageSize(pageSize, CONTACTS_MAX_PAGE_SIZE);

    try {
      return await withRetry(
        async () => {
          const result = await this.people!.people.connections.list({
            resourceName: "people/me",
            pageSize,
            pageToken: pageToken || undefined,
            personFields: personFields ?? this.DEFAULT_PERSON_FIELDS,
            sortOrder: sortOrder as people_v1.Params$Resource$People$Connections$List["sortOrder"],
          });

          return result.data.connections || [];
        },
        { maxRetries: 3 }
      );
    } catch (error: unknown) {
      handleGoogleApiError(error, "list contacts");
    }
  }

  /**
   * Lists every contact, following pagination until the connection list is
   * exhausted.
   *
   * `listContacts` returns a single page and drops `nextPageToken`, so callers
   * that need a complete set (counts, exports, duplicate scans) cannot page for
   * themselves. The People API caps `pageSize` at 1000, so asking for more in a
   * single call fails validation rather than returning everything.
   *
   * @param personFields - Comma-separated fields to request; defaults to the
   *   service defaults
   * @param options - Optional result cap and My Contacts membership filter.
   * @returns Matching contacts in API sort order
   *
   * @example
   * ```typescript
   * const all = await contacts.listAllContacts();
   * console.log(`${all.length} contacts`);
   * ```
   */
  async listAllContacts(
    personFields?: string,
    { maxResults, savedOnly = false }: { maxResults?: number; savedOnly?: boolean } = {}
  ): Promise<Person[]> {
    if (maxResults !== undefined && (!Number.isSafeInteger(maxResults) || maxResults < 1)) {
      throw new ArgumentError("Maximum contacts must be a positive integer");
    }
    await this.initialize();
    this.ensureInitialized();

    const fields = new Set((personFields ?? this.DEFAULT_PERSON_FIELDS).split(","));
    if (savedOnly) fields.add("memberships");
    const personFieldMask = [...fields].join(",");
    const limit = maxResults ?? Infinity;
    const pageSize = Math.min(CONTACTS_MAX_PAGE_SIZE, limit);
    const all: Person[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;

    try {
      do {
        const result = await withRetry(
          async () =>
            await this.people!.people.connections.list({
              resourceName: "people/me",
              pageSize,
              pageToken,
              personFields: personFieldMask,
              sortOrder: "LAST_NAME_ASCENDING",
            }),
          { maxRetries: 3 }
        );

        for (const contact of result.data.connections ?? []) {
          if (savedOnly && !isSavedContact(contact)) continue;
          if (contact.resourceName && seen.has(contact.resourceName)) continue;
          if (contact.resourceName) seen.add(contact.resourceName);
          all.push(contact);
          if (all.length === limit) return all;
        }
        pageToken = result.data.nextPageToken || undefined;
      } while (pageToken);

      return all;
    } catch (error: unknown) {
      handleGoogleApiError(error, "list all contacts");
    }
  }

  /**
   * Gets a single contact by resource name.
   *
   * @param resourceName - Contact resource name (with or without "people/" prefix)
   * @returns Person object with full contact details
   * @throws {NotFoundError} If contact not found
   * @throws {PermissionDeniedError} If user lacks access
   * @throws {ValidationError} If resourceName is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const contact = await contacts.getContact("people/1234567890");
   * const contact2 = await contacts.getContact("1234567890"); // Auto-prefixes
   * ```
   */
  async getContact(resourceName: string, contactOnly = false): Promise<Person> {
    await this.initialize();
    this.ensureInitialized();
    validateResourceId(resourceName, "resourceName");

    const fullResourceName = this.parseResourceName(resourceName);

    try {
      const result = await this.people!.people.get({
        resourceName: fullResourceName,
        personFields: this.DEFAULT_PERSON_FIELDS,
        ...(contactOnly ? { sources: ["READ_SOURCE_TYPE_CONTACT"] } : {}),
      });

      if (!result.data) {
        throw new Error("No contact data returned");
      }
      return result.data;
    } catch (error: unknown) {
      handleGoogleApiError(error, "get contact");
    }
  }

  /**
   * Searches contacts by query string.
   *
   * @param query - Search query (searches names, emails, etc.)
   * @param options - Optional parameters
   * @param options.pageSize - Number of results (1-2000, default: 50)
   *
   * @returns Array of matching Person objects
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {ValidationError} If pageSize is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const results = await contacts.searchContacts("john");
   * const emailResults = await contacts.searchContacts("john@example.com", { pageSize: 100 });
   * ```
   */
  async searchContacts(query: string, options: SearchContactsOptions = {}): Promise<Person[]> {
    await this.initialize();
    this.ensureInitialized();

    const { pageSize = 50 } = options;

    if (pageSize > 0) {
      validatePageSize(pageSize, 2000);
    }

    try {
      return await withRetry(
        async () => {
          const result = await this.people!.people.searchContacts({
            query,
            pageSize,
            readMask: this.DEFAULT_PERSON_FIELDS,
          });

          return (
            result.data.results?.map((r) => r.person).filter((p): p is Person => p !== undefined) || []
          );
        },
        { maxRetries: 3 }
      );
    } catch (error: unknown) {
      handleGoogleApiError(error, "search contacts");
    }
  }

  /**
   * Finds a contact by email address.
   *
   * @param email - Email address to search for
   * @returns Person object if found, null otherwise
   * @throws {ValidationError} If email format is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const contact = await contacts.findContactByEmail("john@example.com");
   * if (contact) {
   *   console.log(`Found: ${contact.names?.[0]?.displayName}`);
   * }
   * ```
   */
  async findContactByEmail(email: string): Promise<Person | null> {
    validateEmail(email);
    const contacts = await this.searchContacts(email);
    return (
      contacts.find(
        (c) =>
          c.emailAddresses?.some(
            (e) => e.value?.toLowerCase() === email.toLowerCase()
          )
      ) || null
    );
  }

  /**
   * Finds a contact by name (searches display name, given name, family name).
   *
   * @param name - Name to search for (partial match)
   * @returns Person object if found, null otherwise
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const contact = await contacts.findContactByName("John");
   * const smith = await contacts.findContactByName("Smith");
   * ```
   */
  async findContactByName(name: string): Promise<Person | null> {
    const contacts = await this.searchContacts(name);
    return (
      contacts.find(
        (c) =>
          c.names?.some(
            (n) =>
              n.displayName?.toLowerCase().includes(name.toLowerCase()) ||
              n.givenName?.toLowerCase().includes(name.toLowerCase()) ||
              n.familyName?.toLowerCase().includes(name.toLowerCase())
          )
      ) || null
    );
  }

  /**
   * Creates a new contact.
   *
   * @param contactData - Contact information
   * @param contactData.firstName - First name
   * @param contactData.lastName - Last name
   * @param contactData.nickname - Nickname
   * @param contactData.email - Email address (validated)
   * @param contactData.phone - Phone number
   * @param contactData.organization - Organization name
   * @param contactData.jobTitle - Job title
   * @param contactData.address - Address (formatted)
   * @param contactData.biography - Biography/notes
   *
   * @returns Created Person object
   * @throws {ValidationError} If email format is invalid
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const contact = await contacts.createContact({
   *   firstName: "John",
   *   lastName: "Doe",
   *   email: "john@example.com",
   *   phone: "+1234567890",
   *   organization: "Acme Corp"
   * });
   * ```
   */
  async createContact(contactData: CreateContactOptions): Promise<Person> {
    await this.initialize();
    this.ensureInitialized();

    // Validate email if provided
    if (contactData.email) {
      validateEmail(contactData.email);
    }

    // Build typed person object (no 'as any')
    const person: Partial<Person> = {};

    if (contactData.firstName || contactData.lastName) {
      person.names = [
        {
          givenName: contactData.firstName,
          familyName: contactData.lastName,
        },
      ];
    }

    if (contactData.nickname) {
      person.nicknames = [{ value: contactData.nickname }];
    }

    if (contactData.email) {
      person.emailAddresses = [{ value: contactData.email }];
    }

    if (contactData.phone) {
      person.phoneNumbers = [{ value: contactData.phone }];
    }

    if (contactData.organization) {
      const org: people_v1.Schema$Organization = { name: contactData.organization };
      if (contactData.jobTitle) {
        org.title = contactData.jobTitle;
      }
      person.organizations = [org];
    }

    if (contactData.address) {
      person.addresses = [{ formattedValue: contactData.address }];
    }

    if (contactData.biography) {
      person.biographies = [{ value: contactData.biography }];
    }

    try {
      const result = await this.people!.people.createContact({
        requestBody: person as people_v1.Schema$Person,
      });

      // Handle the union return type - result could be void or response
      if (!result || typeof result !== "object" || !("data" in result) || !result.data) {
        throw new Error("No contact data returned");
      }
      return result.data;
    } catch (error: unknown) {
      handleGoogleApiError(error, "create contact");
    }
  }

  /** Validate a proposed edit against one fresh snapshot, retaining its version metadata. */
  private async prepareContactUpdate(resourceName: string, changes: ContactFieldChange[], ifMatch?: string) {
    await this.initialize();
    this.ensureInitialized();
    validateResourceId(resourceName, "resourceName");
    for (const change of changes) {
      if (change.field === "email") validateEmail(change.newValue);
    }
    const fullResourceName = this.parseResourceName(resourceName);
    const current = await this.getContact(fullResourceName, true);
    const { person, updatePersonFields } = buildContactUpdate(current, changes, ifMatch);
    return { resourceName: fullResourceName, person, updatePersonFields };
  }

  async previewContactUpdate(resourceName: string, changes: ContactFieldChange[], ifMatch?: string) {
    const prepared = await this.prepareContactUpdate(resourceName, changes, ifMatch);
    return {
      dryRun: true,
      resourceName: prepared.resourceName,
      etag: prepared.person.etag,
      changes,
      updatePersonFields: prepared.updatePersonFields,
    };
  }

  async updateContactFields(resourceName: string, changes: ContactFieldChange[], ifMatch?: string): Promise<Person> {
    const prepared = await this.prepareContactUpdate(resourceName, changes, ifMatch);
    return this.writeContactUpdate(prepared.resourceName, prepared.person, prepared.updatePersonFields);
  }

  private async writeContactUpdate(resourceName: string, person: Person, updatePersonFields: string): Promise<Person> {
    try {
      const result = await this.people!.people.updateContact({
        resourceName,
        requestBody: person,
        updatePersonFields,
      });
      if (!result || typeof result !== "object" || !("data" in result) || !result.data) {
        throw new Error("No contact data returned");
      }
      return result.data;
    } catch (error: unknown) {
      handleGoogleApiError(error, "update contact");
    }
  }

  /**
   * Deletes a contact.
   *
   * @param resourceName - Contact resource name to delete
   * @returns Success indicator
   * @throws {NotFoundError} If contact not found
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {ValidationError} If resourceName is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * await contacts.deleteContact("people/1234567890");
   * ```
   */
  async deleteContact(resourceName: string): Promise<{ success: boolean }> {
    await this.initialize();
    this.ensureInitialized();
    validateResourceId(resourceName, "resourceName");

    const fullResourceName = this.parseResourceName(resourceName);

    try {
      await this.people!.people.deleteContact({
        resourceName: fullResourceName,
      });
      return { success: true };
    } catch (error: unknown) {
      handleGoogleApiError(error, "delete contact");
    }
  }

  // ============= CONTACT GROUP OPERATIONS =============

  /**
   * Lists all contact groups.
   *
   * @returns Array of ContactGroup objects
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const groups = await contacts.getContactGroups();
   * ```
   */
  async getContactGroups(): Promise<ContactGroup[]> {
    await this.initialize();
    this.ensureInitialized();
    return this.groupManager!.getContactGroups();
  }

  /**
   * Creates a new contact group.
   *
   * @param name - Group name
   * @returns Created ContactGroup object
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {ValidationError} If name is empty
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const group = await contacts.createContactGroup("Work Contacts");
   * ```
   */
  async createContactGroup(name: string): Promise<ContactGroup> {
    await this.initialize();
    this.ensureInitialized();
    return this.groupManager!.createContactGroup(name);
  }

  /**
   * Deletes a contact group.
   *
   * @param resourceName - Group resource name to delete
   * @returns Success indicator
   * @throws {NotFoundError} If group not found
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {ValidationError} If resourceName is invalid
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * await contacts.deleteContactGroup("contactGroups/123");
   * ```
   */
  async deleteContactGroup(resourceName: string): Promise<{ success: boolean }> {
    await this.initialize();
    this.ensureInitialized();
    return this.groupManager!.deleteContactGroup(resourceName);
  }

  /**
   * Adds contacts to a group.
   *
   * @param groupResourceName - Group to add contacts to
   * @param contactResourceNames - Array of contact resource names to add
   * @returns Count of contacts added
   * @throws {NotFoundError} If group or contacts not found
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.addContactsToGroup(
   *   "contactGroups/123",
   *   ["people/456", "people/789"]
   * );
   * console.log(`Added ${result.addedContacts} contacts`);
   * ```
   */
  async addContactsToGroup(
    groupResourceName: string,
    contactResourceNames: string[]
  ): Promise<{ addedContacts: number }> {
    await this.initialize();
    this.ensureInitialized();
    return this.groupManager!.addContactsToGroup(groupResourceName, contactResourceNames);
  }

  /**
   * Removes contacts from a group.
   *
   * @param groupResourceName - Group to remove contacts from
   * @param contactResourceNames - Array of contact resource names to remove
   * @returns Count of contacts removed
   * @throws {NotFoundError} If group or contacts not found
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.removeContactsFromGroup(
   *   "contactGroups/123",
   *   ["people/456"]
   * );
   * ```
   */
  async removeContactsFromGroup(
    groupResourceName: string,
    contactResourceNames: string[]
  ): Promise<{ removedContacts: number }> {
    await this.initialize();
    this.ensureInitialized();
    return this.groupManager!.removeContactsFromGroup(groupResourceName, contactResourceNames);
  }

  /**
   * Gets all contacts in a group.
   *
   * @param groupResourceName - Group resource name
   * @param options - Optional parameters
   * @param options.pageSize - Max contacts to return (default: 50)
   * @returns Object with contacts array
   * @throws {NotFoundError} If group not found
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const { contacts } = await contacts.getContactsInGroup("contactGroups/123");
   * ```
   */
  async getContactsInGroup(
    groupResourceName: string,
    options: ListContactsOptions = {}
  ): Promise<{ contacts: Person[] }> {
    await this.initialize();
    this.ensureInitialized();
    const { pageSize = 50 } = options;
    return this.groupManager!.getContactsInGroup(groupResourceName, pageSize);
  }

  // ============= PROFILE & BATCH OPERATIONS =============

  /**
   * Gets the user's own profile (people/me).
   *
   * @returns Person object representing user's profile
   * @throws {PermissionDeniedError} If user lacks permissions
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const profile = await contacts.getMyProfile();
   * console.log(`Name: ${profile.names?.[0]?.displayName}`);
   * ```
   */
  async getMyProfile(): Promise<Person> {
    await this.initialize();
    this.ensureInitialized();

    try {
      const result = await this.people!.people.get({
        resourceName: "people/me",
        personFields: this.DEFAULT_PERSON_FIELDS,
      });

      if (!result.data) {
        throw new Error("No profile data returned");
      }
      return result.data;
    } catch (error: unknown) {
      handleGoogleApiError(error, "get profile");
    }
  }

  /**
   * Creates multiple contacts in batches (with rate limiting).
   *
   * @param contactsData - Array of contact data objects
   * @returns Object with successfully created contacts and any per-item failures
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const { created, failures } = await contacts.batchCreateContacts([
   *   { firstName: "John", email: "john@example.com" },
   *   { firstName: "Jane", email: "jane@example.com" }
   * ]);
   * ```
   */
  async batchCreateContacts(contactsData: CreateContactOptions[]): Promise<{
    created: Person[];
    failures: { index: number; data: CreateContactOptions; error: unknown }[];
  }> {
    const created: Person[] = [];
    const failures: { index: number; data: CreateContactOptions; error: unknown }[] = [];
    const BATCH_SIZE = 5;
    const DELAY_MS = 100;

    for (let i = 0; i < contactsData.length; i += BATCH_SIZE) {
      const batch = contactsData.slice(i, i + BATCH_SIZE);

      await Promise.all(
        batch.map(async (data, batchOffset) => {
          const globalIndex = i + batchOffset;
          try {
            const contact = await this.createContact(data);
            created.push(contact);
          } catch (error: unknown) {
            this.logger.debug(`Failed to create contact at index ${globalIndex}`, { error });
            failures.push({ index: globalIndex, data, error });
          }
        })
      );

      if (i + BATCH_SIZE < contactsData.length) {
        await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      }
    }

    return { created, failures };
  }

  /**
   * Deletes multiple contacts in batches (with rate limiting).
   *
   * @param resourceNames - Array of contact resource names to delete
   * @returns Count of successfully deleted contacts
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.batchDeleteContacts([
   *   "people/123",
   *   "people/456"
   * ]);
   * console.log(`Deleted ${result.deletedContacts} contacts`);
   * ```
   */
  async batchDeleteContacts(resourceNames: string[]): Promise<{ deletedContacts: number }> {
    let deleted = 0;
    const BATCH_SIZE = 5;
    const DELAY_MS = 100;

    for (let i = 0; i < resourceNames.length; i += BATCH_SIZE) {
      const batch = resourceNames.slice(i, i + BATCH_SIZE);

      await Promise.all(
        batch.map(async (rn) => {
          try {
            await this.deleteContact(rn);
            deleted++;
          } catch (error) {
            // Silently fail for individual delete errors
            this.logger.debug(`Failed to delete contact ${rn}`, { error });
          }
        })
      );

      if (i + BATCH_SIZE < resourceNames.length) {
        await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      }
    }

    return { deletedContacts: deleted };
  }

  // ============= DUPLICATE DETECTION =============

  /** Scans all connections by default. The limit, when set, caps the number of cards scanned. */
  async findDuplicates(options: {
    criteria?: string[];
    threshold?: number;
    maxResults?: number;
  } = {}) {
    const contacts = await this.listAllContacts(this.DUPLICATE_DETECTION_FIELDS, {
      maxResults: options.maxResults,
    });
    return this.matcher!.findDuplicates(contacts, options);
  }

  /**
   * Copy selected fields and, if requested, a saved photo into the target card.
   * Each source card is kept so its details and photo can still be reviewed.
   */
  async mergeContacts(
    sourceResourceNames: string[],
    targetResourceName: string,
    { dryRun = true, ifMatch, keepPhoto }: { dryRun?: boolean; ifMatch?: string; keepPhoto?: string } = {}
  ) {
    const resourceName = (name: string) => {
      if (!/^(?:people\/)?[\w-]+$/.test(name)) throw new ArgumentError("Invalid contact resource name");
      return this.parseResourceName(name);
    };
    const requested = [targetResourceName, ...sourceResourceNames].map(resourceName);
    const chosenPhotoResource = keepPhoto === undefined ? undefined : resourceName(keepPhoto);
    if (requested.length < 2 || new Set(requested).size !== requested.length) {
      throw new ArgumentError("Select a target and at least one distinct source contact");
    }

    // Complete authentication before fetching multiple cards.
    await this.initialize();
    const [target, ...sources] = await Promise.all(requested.map((name) => this.getContact(name, true)));
    const resolved = sources.flatMap(({ resourceName }) => resourceName ? [resourceName] : []);
    if (!target?.resourceName || new Set([target.resourceName, ...resolved]).size !== requested.length) {
      throw new ArgumentError("The selected resources did not resolve to distinct contacts");
    }
    if (ifMatch !== undefined && target.etag !== ifMatch) {
      throw new ArgumentError("Target version does not match --if-match; preview the merge again");
    }

    const { preview: photo, copyFrom, targetIdentity } = planContactMergePhoto(target, sources, chosenPhotoResource);
    if (!dryRun && photo.requiresChoice) {
      throw new ArgumentError("These cards have different saved photos. Preview the merge and choose one with --keep-photo <contact-id>");
    }
    const { person, additions, updatePersonFields } = buildContactMerge(target, sources);
    const photoBytes = !dryRun && copyFrom ? await downloadContactMergePhoto(copyFrom.reference) : undefined;
    let mergedContact = target;
    if (!dryRun && updatePersonFields) {
      mergedContact = await this.writeContactUpdate(target.resourceName, person, updatePersonFields);
    }
    if (copyFrom && photoBytes) {
      try {
        // The photo endpoint has no ETag precondition. Read both cards again
        // after any detail write so we can catch a changed photo before copying.
        const [currentTarget, currentSource] = await Promise.all([
          this.getContact(target.resourceName, true),
          this.getContact(copyFrom.resourceName, true),
        ]);
        const expectedVersion = mergedContact.metadata?.sources?.find(({ type }) => type === "CONTACT")?.etag;
        const currentVersion = currentTarget.metadata?.sources?.find(({ type }) => type === "CONTACT")?.etag;
        if (currentTarget.resourceName !== target.resourceName || currentSource.resourceName !== copyFrom.resourceName ||
            (expectedVersion && currentVersion !== expectedVersion) ||
            savedContactPhoto(currentTarget)?.identity !== targetIdentity ||
            savedContactPhoto(currentSource)?.identity !== copyFrom.identity) {
          throw new ArgumentError("A selected contact changed during the merge");
        }
        const result = await this.people!.people.updateContactPhoto({
          resourceName: target.resourceName,
          requestBody: {
            photoBytes,
            personFields: this.DEFAULT_PERSON_FIELDS,
            sources: ["READ_SOURCE_TYPE_CONTACT"],
          },
        });
        const updated = result.data.person;
        if (updated?.resourceName !== target.resourceName || !savedContactPhoto(updated)) {
          throw new ArgumentError("Google did not return the updated contact photo");
        }
        mergedContact = updated;
      } catch (error: unknown) {
        const reason = error instanceof ArgumentError ? error.message : "Google did not confirm the contact photo copy";
        const details = updatePersonFields ? " Contact details were already added to the target." : "";
        // Don't retry the whole merge after a separate photo request.
        throw new ServiceError(`${reason}.${details} Preview the current cards before retrying.`, "CONTACT_PHOTO_COPY_FAILED");
      }
    }
    return {
      dryRun,
      target: target.resourceName,
      sources: resolved,
      etag: target.etag,
      additions,
      updatePersonFields,
      photo,
      ...(!dryRun ? { mergedContact } : {}),
    };
  }

  // ============= DATA QUALITY ANALYSIS =============

  /**
   * Finds contacts with missing first or last names.
   *
   * @param options - Options
   * @param options.pageSize - Max contacts to analyze (default: 100)
   * @returns Object with contacts missing names and analysis metadata
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.findContactsWithMissingNames();
   * console.log(`Found ${result.contactsWithIssues} contacts with missing names`);
   * ```
   */
  async findContactsWithMissingNames(options: {
    pageSize?: number;
  }): Promise<{
    contacts: {
      resourceName: string;
      displayName: string;
      email?: string;
      phone?: string;
      organization?: string;
      issueType: string;
      surnameHints: string[];
    }[];
    totalContacts: number;
    contactsWithIssues: number;
  }> {
    await this.initialize();

    const { pageSize = 100 } = options;

    const contacts = await this.listContacts({ pageSize });

    return this.analyzer!.findContactsWithMissingNames(contacts);
  }

  /**
   * Finds contacts with generic names (e.g., "Contact", "Home", "Test").
   *
   * @param options - Options
   * @param options.pageSize - Max contacts to analyze (default: 100)
   * @returns Object with contacts having generic names
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.findContactsWithGenericNames();
   * ```
   */
  async findContactsWithGenericNames(options: {
    pageSize?: number;
  }): Promise<{
    contacts: {
      resourceName: string;
      displayName: string;
      email?: string;
      phone?: string;
      organization?: string;
      surnameHints: string[];
    }[];
    totalContacts: number;
    contactsWithGenericNames: number;
  }> {
    await this.initialize();

    const { pageSize = 100 } = options;

    const contacts = await this.listContacts({ pageSize });

    return this.analyzer!.findContactsWithGenericNames(contacts);
  }

  /**
   * Analyzes contacts to identify likely auto-imported entries.
   *
   * @param options - Options
   * @param options.pageSize - Max contacts to analyze (default: 100)
   * @returns Object with imported contacts and confidence scores
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.analyzeImportedContacts();
   * console.log(`Found ${result.importedContacts} likely imported contacts`);
   * ```
   */
  async analyzeImportedContacts(options: {
    pageSize?: number;
  }): Promise<{
    contacts: {
      resourceName: string;
      displayName: string;
      email?: string;
      phone?: string;
      organization?: string;
      issueType: string;
      confidence: number;
    }[];
    totalContacts: number;
    importedContacts: number;
  }> {
    await this.initialize();

    const { pageSize = 100 } = options;

    const contacts = await this.listContacts({ pageSize });

    return this.analyzer!.analyzeImportedContacts(contacts);
  }

  // ============= MARKETING DETECTION =============

  /**
   * Detects marketing contacts using email patterns, name patterns, and heuristics.
   *
   * @param options - Options
   * @param options.pageSize - Max contacts to analyze (default: 200)
   * @returns Object with marketing contacts, confidence scores, and detection reasons
   * @throws {InitializationError} If service not initialized
   *
   * @example
   * ```typescript
   * const result = await contacts.detectMarketingContacts();
   * console.log(`Found ${result.marketingContacts} marketing contacts`);
   *
   * // Review high-confidence detections
   * const highConfidence = result.contacts.filter(c => c.confidence >= 80);
   * ```
   */
  async detectMarketingContacts(options: {
    pageSize?: number;
  }): Promise<{
    contacts: {
      resourceName: string;
      displayName: string;
      email?: string;
      detectionReasons: string[];
      confidence: number;
    }[];
    totalContacts: number;
    marketingContacts: number;
  }> {
    await this.initialize();

    const { pageSize = 200 } = options;

    const contacts = await this.listContacts({ pageSize });

    return this.analyzer!.detectMarketingContacts(contacts);
  }

}
