import chalk from "chalk";
import { parseContactUpdate } from "../services/contact-update.ts";
import ora from "ora";
import { parseArgs } from "node:util";
import type { Person, ContactGroup } from "../types/google-apis.ts";
import { CONTACTS_MAX_PAGE_SIZE, ContactsService, isSavedContact } from "../services/contacts-service.ts";
import { ArgumentError } from "../services/errors.ts";
import { logger } from "../utils/logger.ts";
import { SEPARATOR } from "../utils/format.ts";
import { printSectionHeader } from "../utils/output.ts";
import { handleCommandWithRetry } from "../utils/command-handler.ts";
import { CommandRegistry } from "./registry.ts";

const contactsRegistry = new CommandRegistry<ContactsService>()
  .register("list", (svc, args) => listContacts(svc, args))
  .register("get", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: resourceName is required", "gwork contacts get <resourceName>");
    }
    return getContact(svc, args[0], args.slice(1));
  })
  .register("search", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: search query is required", "gwork contacts search <query>");
    }
    return searchContacts(svc, args[0], args.slice(1));
  })
  .register("find-email", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: email is required", "gwork contacts find-email <email>");
    }
    return findContactByEmail(svc, args[0]);
  })
  .register("find-name", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: name is required", "gwork contacts find-name <name>");
    }
    return findContactByName(svc, args[0]);
  })
  .register("create", (svc, args) => createContact(svc, args))
  .register("update", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: resourceName is required", "gwork contacts update <resourceName> [options]");
    }
    return updateContact(svc, args[0], args.slice(1));
  })
  .register("delete", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: resourceName is required", "gwork contacts delete <resourceName> --confirm");
    }
    return deleteContact(svc, args[0], args.slice(1));
  })
  .register("groups", (svc, args) => listGroups(svc, args))
  .register("group-contacts", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: groupResourceName is required", "gwork contacts group-contacts <groupResourceName>");
    }
    return getContactsInGroup(svc, args[0], args.slice(1));
  })
  .register("create-group", (svc, args) => {
    if (args.length === 0) {
      throw new ArgumentError("Error: group name is required", "gwork contacts create-group <name> --confirm");
    }
    return createGroup(svc, args[0]!, args.slice(1));
  })
  .register("delete-group", (svc, args) => {
    if (args.length === 0 || !args[0]) {
      throw new ArgumentError("Error: groupResourceName is required", "gwork contacts delete-group <groupResourceName> --confirm");
    }
    return deleteGroup(svc, args[0], args.slice(1));
  })
  .register("add-to-group", (svc, args) => {
    if (args.length < 2) {
      throw new ArgumentError("Error: groupResourceName and at least one contactResourceName are required", "gwork contacts add-to-group <groupResourceName> <contactResourceName...> --confirm");
    }
    return addToGroup(svc, args[0]!, args.slice(1, -1), args.slice(-1));
  })
  .register("remove-from-group", (svc, args) => {
    if (args.length < 2) {
      throw new ArgumentError("Error: groupResourceName and at least one contactResourceName are required", "gwork contacts remove-from-group <groupResourceName> <contactResourceName...> --confirm");
    }
    return removeFromGroup(svc, args[0]!, args.slice(1, -1), args.slice(-1));
  })
  .register("batch-create", (svc, args) => {
    if (args.length === 0) {
      throw new ArgumentError("Error: JSON file path is required", "gwork contacts batch-create <jsonFile> --confirm");
    }
    return batchCreateContacts(svc, args[0]!, args.slice(1));
  })
  .register("batch-delete", (svc, args) => {
    if (args.length === 0) {
      throw new ArgumentError("Error: at least one resourceName is required", "gwork contacts batch-delete <resourceName...> --confirm");
    }
    return batchDeleteContacts(svc, args);
  })
  .register("profile", (svc, args) => getProfile(svc, args))
  .register("stats", (svc, args) => getStats(svc, args))
  .register("duplicates", (svc, args) => findDuplicates(svc, args))
  .register("merge", (svc, args) => mergeContacts(svc, args))
  .register("auto-merge", (svc, args) => {
    if (args.includes("--confirm")) {
      throw new ArgumentError("Automatic merging was removed. Review candidates and merge explicit contact IDs.");
    }
    return findDuplicates(svc, args.filter((arg) => arg !== "--dry-run"));
  })
  .register("find-missing-names", (svc, args) => findMissingNames(svc, args))
  .register("analyze-generic-names", (svc, args) => analyzeGenericNames(svc, args))
  .register("analyze-imported", (svc, args) => analyzeImportedContacts(svc, args))
  .register("detect-marketing", (svc, args) => detectMarketing(svc, args));

export async function handleContactsCommand(
  subcommand: string,
  args: string[],
  account = "default",
  serviceFactory: (account: string) => ContactsService = (acc) => new ContactsService(acc)
) {
  const config = logger.getConfig();
  const json = args.some((arg, index) => (arg === "--format" || arg === "-f") && args[index + 1] === "json");
  if (json) logger.configure({ outputToStderr: true });
  try {
    await handleCommandWithRetry({
      serviceName: "Contacts",
      account,
      subcommand,
      serviceFactory,
      execute: (svc) => contactsRegistry.execute(subcommand, svc, args),
    });
  } finally {
    logger.configure(config);
  }
}

async function listContacts(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Fetching contacts...").start();
  try {
    const { values } = parseArgs({
      args,
      options: {
        all: { type: "boolean" },
        max: { type: "string", short: "n" },
        scope: { type: "string", default: "connections" },
        format: { type: "string", short: "f", default: "table" },
      },
    });
    const json = contactJsonFormat(values.format);
    if (values.scope !== "saved" && values.scope !== "connections") {
      throw new ArgumentError("--scope must be saved or connections");
    }
    if (values.all && values.max !== undefined) {
      throw new ArgumentError("Specify either --all or --max");
    }
    const maxResults = values.all ? undefined : (parseContactLimit(values.max) ?? 50);
    const savedOnly = values.scope === "saved";
    const contacts = savedOnly || maxResults === undefined || maxResults > CONTACTS_MAX_PAGE_SIZE
      ? await contactsService.listAllContacts(undefined, { maxResults, savedOnly })
      : await contactsService.listContacts({ pageSize: maxResults });

    spinner.succeed(`Found ${contacts.length} contact(s)`);

    if (contacts.length === 0 && !json) {
      logger.info(chalk.yellow("No contacts found"));
      return;
    }

    if (json) {
      await writeContactJson(contacts);
    } else {
      printSectionHeader("\nContacts:");
      contacts.forEach((contact: Person, index: number) => {
        const name = contact.names?.[0]?.displayName || "No name";
        const email = contact.emailAddresses?.[0]?.value || "";
        const phone = contact.phoneNumbers?.[0]?.value || "";

        logger.info(`\n${chalk.bold(`${index + 1}.`)} ${chalk.cyan(name)}`);
        if (email) logger.info(`   ${chalk.gray("Email:")} ${email}`);
        if (phone) logger.info(`   ${chalk.gray("Phone:")} ${phone}`);
        if (contact.organizations?.[0]?.name) {
          logger.info(`   ${chalk.gray("Organization:")} ${contact.organizations[0].name}`);
        }
      });
    }

  } catch (error: unknown) {
    spinner.fail("Failed to fetch contacts");
    throw error;
  }
}

async function getContact(contactsService: ContactsService, resourceName: string, args: string[]) {
  const spinner = ora("Fetching contact...").start();
  try {
    const options: { format: string } = { format: "full" };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const contact = await contactsService.getContact(resourceName);

    spinner.succeed("Contact fetched successfully");

    if (options.format === "json") {
      console.log(JSON.stringify(contact, null, 2));
    } else {
      printSectionHeader("\nContact Details:");

      const name = contact.names?.[0]?.displayName || "No name";
      logger.info(`${chalk.cyan("Name:")} ${name}`);

      if (contact.emailAddresses && contact.emailAddresses.length > 0) {
        logger.info(`\n${chalk.cyan("Email Addresses:")}`);
        contact.emailAddresses.forEach((email, index) => {
          const primary = email.metadata?.primary ? " (Primary)" : "";
          logger.info(`  ${index + 1}. ${email.value}${primary}`);
        });
      }

      if (contact.phoneNumbers && contact.phoneNumbers.length > 0) {
        logger.info(`\n${chalk.cyan("Phone Numbers:")}`);
        contact.phoneNumbers.forEach((phone, index) => {
          const primary = phone.metadata?.primary ? " (Primary)" : "";
          logger.info(`  ${index + 1}. ${phone.value}${primary}`);
        });
      }

      if (contact.organizations && contact.organizations.length > 0) {
        logger.info(`\n${chalk.cyan("Organizations:")}`);
        contact.organizations.forEach((org, index) => {
          logger.info(`  ${index + 1}. ${org.name}`);
          if (org.title) logger.info(`     Title: ${org.title}`);
        });
      }

      if (contact.addresses && contact.addresses.length > 0) {
        logger.info(`\n${chalk.cyan("Addresses:")}`);
        contact.addresses.forEach((addr, index) => {
          const primary = addr.metadata?.primary ? " (Primary)" : "";
          logger.info(`  ${index + 1}. ${addr.formattedValue}${primary}`);
        });
      }

      if (contact.biographies && contact.biographies.length > 0 && contact.biographies[0]?.value) {
        logger.info(`\n${chalk.cyan("Biography:")}`);
        logger.info(contact.biographies[0].value);
      }
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to fetch contact");
    throw error;
  }
}

async function searchContacts(contactsService: ContactsService, query: string, args: string[]) {
  const spinner = ora("Searching contacts...").start();
  try {
    const options: { max: number; format: string } = { max: 50, format: "table" };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-n" || arg === "--max") {
        const value = args[++i]!;
        if (value) options.max = parseInt(value, 10);
      } else if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const contacts = await contactsService.searchContacts(query, {
      pageSize: options.max,
    });

    spinner.succeed(`Found ${contacts.length} contact(s) matching "${query}"`);

    if (contacts.length === 0 && options.format !== "json") {
      logger.info(chalk.yellow("No contacts found"));
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(contacts, null, 2));
    } else {
      printSectionHeader(`\nSearch Results for "${query}":`);
      contacts.forEach((contact: Person, index: number) => {
        const name = contact.names?.[0]?.displayName || "No name";
        const email = contact.emailAddresses?.[0]?.value || "";

        logger.info(`\n${chalk.bold(`${index + 1}.`)} ${chalk.cyan(name)}`);
        if (email) logger.info(`   ${chalk.gray("Email:")} ${email}`);
      });
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Search failed");
    throw error;
  }
}

async function findContactByEmail(contactsService: ContactsService, email: string) {
  const spinner = ora("Finding contact by email...").start();
  try {
    const contact = await contactsService.findContactByEmail(email);

    if (!contact) {
      spinner.fail(`No contact found with email: ${email}`);
      process.exit(0);
    }

    spinner.succeed("Contact found");

    printSectionHeader("\nContact Found:");

    const name = contact.names?.[0]?.displayName || "No name";
    logger.info(`${chalk.cyan("Name:")} ${name}`);
    logger.info(`${chalk.cyan("Email:")} ${email}`);

    if (contact.phoneNumbers?.[0]) {
      logger.info(`${chalk.cyan("Phone:")} ${contact.phoneNumbers[0].value}`);
    }

    if (contact.organizations?.[0]) {
      logger.info(`${chalk.cyan("Organization:")} ${contact.organizations[0].name}`);
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to find contact");
    throw error;
  }
}

async function findContactByName(contactsService: ContactsService, name: string) {
  const spinner = ora("Finding contact by name...").start();
  try {
    const contact = await contactsService.findContactByName(name);

    if (!contact) {
      spinner.fail(`No contact found with name: ${name}`);
      process.exit(0);
    }

    spinner.succeed("Contact found");

    printSectionHeader("\nContact Found:");

    const displayName = contact.names?.[0]?.displayName || "No name";
    logger.info(`${chalk.cyan("Name:")} ${displayName}`);

    if (contact.emailAddresses?.[0]) {
      logger.info(`${chalk.cyan("Email:")} ${contact.emailAddresses[0].value}`);
    }

    if (contact.phoneNumbers?.[0]) {
      logger.info(`${chalk.cyan("Phone:")} ${contact.phoneNumbers[0].value}`);
    }

    if (contact.organizations?.[0]) {
      logger.info(`${chalk.cyan("Organization:")} ${contact.organizations[0].name}`);
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to find contact");
    throw error;
  }
}

async function createContact(contactsService: ContactsService, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts create [options] --confirm");
  }

  const spinner = ora("Creating contact...").start();
  try {
    const options: {
      firstName?: string;
      lastName?: string;
      email?: string;
      phone?: string;
      organization?: string;
      jobTitle?: string;
    } = {};

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "--first-name") {
        const value = args[++i]!;
        if (value) options.firstName = value;
      } else if (arg === "--last-name") {
        const value = args[++i]!;
        if (value) options.lastName = value;
      } else if (arg === "--email") {
        const value = args[++i]!;
        if (value) options.email = value;
      } else if (arg === "--phone") {
        const value = args[++i]!;
        if (value) options.phone = value;
      } else if (arg === "--organization") {
        const value = args[++i]!;
        if (value) options.organization = value;
      } else if (arg === "--job-title") {
        const value = args[++i]!;
        if (value) options.jobTitle = value;
      }
    }

    if (!options.firstName && !options.lastName && !options.email) {
      spinner.fail("Missing required options");
      throw new ArgumentError("At least one of --first-name, --last-name, or --email is required", "gwork contacts create [--first-name NAME] [--last-name NAME] [--email EMAIL] --confirm");
    }

    const contact = await contactsService.createContact(options);

    spinner.succeed("Contact created successfully");

    logger.info(chalk.green("\nCreated Contact:"));
    logger.info(SEPARATOR);
    const name = contact.names?.[0]?.displayName || "No name";
    logger.info(`${chalk.cyan("Name:")} ${name}`);
    logger.info(`${chalk.cyan("Resource Name:")} ${contact.resourceName}`);

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to create contact");
    throw error;
  }
}

async function updateContact(contactsService: ContactsService, resourceName: string, args: string[]) {
  const confirm = args.includes("--confirm");
  const { changes, dryRun, ifMatch, json } = parseContactUpdate(args);

  if (!confirm && !dryRun) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts update <resourceName> [options] --confirm");
  }

  const spinner = ora(dryRun ? "Previewing contact update..." : "Updating contact...").start();
  try {
    if (dryRun) {
      const preview = await contactsService.previewContactUpdate(resourceName, changes, ifMatch);
      spinner.succeed("Preview validated; no changes written");
      if (json) console.log(JSON.stringify(preview, null, 2));
      else {
        logger.info(`Contact: ${preview.resourceName}\nETag: ${preview.etag}`);
        for (const change of preview.changes) {
          logger.info(`${change.field}: ${JSON.stringify(change.oldValue)} → ${JSON.stringify(change.newValue)}`);
        }
      }
      process.exit(0);
      return;
    }
    const contact = await contactsService.updateContactFields(resourceName, changes, ifMatch);

    spinner.succeed("Contact updated successfully");

    if (json) {
      console.log(JSON.stringify(contact, null, 2));
      process.exit(0);
      return;
    }
    logger.info(chalk.green("\nUpdated Contact:"));
    logger.info(SEPARATOR);
    const name = contact.names?.[0]?.displayName || "No name";
    logger.info(`${chalk.cyan("Name:")} ${name}`);
    logger.info(`${chalk.cyan("Resource Name:")} ${contact.resourceName}`);

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to update contact");
    throw error;
  }
}

async function deleteContact(contactsService: ContactsService, resourceName: string, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts delete <resourceName> --confirm");
  }

  const spinner = ora("Deleting contact...").start();
  try {
    await contactsService.deleteContact(resourceName);

    spinner.succeed("Contact deleted successfully");
    logger.info(chalk.green("Contact has been deleted"));

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to delete contact");
    throw error;
  }
}

async function listGroups(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Fetching contact groups...").start();
  try {
    const options: { format: string } = { format: "table" };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const groups = await contactsService.getContactGroups();

    spinner.succeed(`Found ${groups.length} contact group(s)`);

    if (groups.length === 0 && options.format !== "json") {
      logger.info(chalk.yellow("No contact groups found"));
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(groups, null, 2));
    } else {
      printSectionHeader("\nContact Groups:");
      groups.forEach((group: ContactGroup, index: number) => {
        const name = group.name || "No name";
        const memberCount = (group.memberCount || 0).toString();

        logger.info(`\n${chalk.bold(`${index + 1}.`)} ${chalk.cyan(name)}`);
        logger.info(`   ${chalk.gray("Members:")} ${memberCount}`);
        logger.info(`   ${chalk.gray("Resource:")} ${group.resourceName}`);
      });
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to fetch contact groups");
    throw error;
  }
}

async function createGroup(contactsService: ContactsService, name: string, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts create-group <name> --confirm");
  }

  const spinner = ora("Creating contact group...").start();
  try {
    const group = await contactsService.createContactGroup(name);

    spinner.succeed("Contact group created successfully");

    printSectionHeader("\nCreated Group:");
    logger.info(`${chalk.cyan("Name:")} ${group.name}`);
    logger.info(`${chalk.cyan("Resource Name:")} ${group.resourceName}`);

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to create contact group");
    throw error;
  }
}

async function deleteGroup(contactsService: ContactsService, resourceName: string, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts delete-group <groupResourceName> --confirm");
  }

  const spinner = ora("Deleting contact group...").start();
  try {
    await contactsService.deleteContactGroup(resourceName);

    spinner.succeed("Contact group deleted successfully");
    logger.info(chalk.green("Contact group has been deleted"));

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to delete contact group");
    throw error;
  }
}

async function getContactsInGroup(contactsService: ContactsService, groupResourceName: string, _args: string[]) {
  const spinner = ora("Fetching contacts in group...").start();
  try {
    const result = await contactsService.getContactsInGroup(groupResourceName);

    spinner.succeed(`Found ${result.contacts.length} contact(s) in group`);

    if (result.contacts.length === 0) {
      logger.info(chalk.yellow("No contacts in this group"));
      process.exit(0);
    }

    printSectionHeader("\nContacts in Group:");
    result.contacts.forEach((contact: Person, index: number) => {
      const name = contact.names?.[0]?.displayName || "No name";
      const email = contact.emailAddresses?.[0]?.value || "";

      logger.info(`\n${chalk.bold(`${index + 1}.`)} ${chalk.cyan(name)}`);
      if (email) logger.info(`   ${chalk.gray("Email:")} ${email}`);
    });

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to fetch contacts in group");
    throw error;
  }
}

async function addToGroup(contactsService: ContactsService, groupResourceName: string, contactResourceNames: string[], confirmArgs: string[]) {
  const confirm = confirmArgs.includes("--confirm") || confirmArgs[0] === "--confirm";

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts add-to-group <groupResourceName> <contactResourceName...> --confirm");
  }

  const spinner = ora("Adding contacts to group...").start();
  try {
    const result = await contactsService.addContactsToGroup(groupResourceName, contactResourceNames);

    spinner.succeed(`Added ${result.addedContacts} contact(s) to group`);
    logger.info(chalk.green("Contacts have been added to group"));

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to add contacts to group");
    throw error;
  }
}

async function removeFromGroup(contactsService: ContactsService, groupResourceName: string, contactResourceNames: string[], confirmArgs: string[]) {
  const confirm = confirmArgs.includes("--confirm") || confirmArgs[0] === "--confirm";

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts remove-from-group <groupResourceName> <contactResourceName...> --confirm");
  }

  const spinner = ora("Removing contacts from group...").start();
  try {
    const result = await contactsService.removeContactsFromGroup(groupResourceName, contactResourceNames);

    spinner.succeed(`Removed ${result.removedContacts} contact(s) from group`);
    logger.info(chalk.green("Contacts have been removed from group"));

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to remove contacts from group");
    throw error;
  }
}

async function batchCreateContacts(contactsService: ContactsService, jsonFile: string, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts batch-create <jsonFile> --confirm");
  }

  const spinner = ora("Creating contacts...").start();
  try {
    const fs = await import("node:fs");
    const contactsData = JSON.parse(fs.readFileSync(jsonFile, "utf8"));

    if (!Array.isArray(contactsData)) {
      throw new Error("JSON file must contain an array of contact objects");
    }

    const { created, failures } = await contactsService.batchCreateContacts(contactsData);

    if (failures.length > 0) {
      spinner.warn(`Created ${created.length} contact(s); ${failures.length} failed`);
    } else {
      spinner.succeed(`Created ${created.length} contact(s) successfully`);
    }

    if (created.length > 0) {
      printSectionHeader("\nCreated Contacts:");
      created.forEach((contact) => {
        const name = contact.names?.[0]?.displayName || "No name";
        logger.info(chalk.cyan(name));
      });
    }

    if (failures.length > 0) {
      printSectionHeader("\nFailed Contacts:");
      failures.forEach(({ index, data, error }) => {
        const name = data.firstName || data.lastName || `index ${index}`;
        const msg = error instanceof Error ? error.message : String(error);
        logger.info(chalk.red(`  [${index}] ${name}: ${msg}`));
      });
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to batch create contacts");
    throw error;
  }
}

async function batchDeleteContacts(contactsService: ContactsService, args: string[]) {
  const confirm = args.includes("--confirm");

  if (!confirm) {
    throw new ArgumentError("Please use --confirm flag to confirm this operation", "gwork contacts batch-delete <resourceName...> --confirm");
  }

  const resourceNames = args.filter((arg) => arg !== "--confirm");

  const spinner = ora("Deleting contacts...").start();
  try {
    const result = await contactsService.batchDeleteContacts(resourceNames);

    spinner.succeed(`Deleted ${result.deletedContacts} contact(s) successfully`);
    logger.info(chalk.green("Contacts have been deleted"));

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to batch delete contacts");
    throw error;
  }
}

async function getProfile(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Fetching your profile...").start();
  try {
    const options: { format: string } = { format: "full" };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const profile = await contactsService.getMyProfile();

    spinner.succeed("Profile fetched successfully");

    if (options.format === "json") {
      console.log(JSON.stringify(profile, null, 2));
    } else {
      printSectionHeader("\nYour Profile:");

      const name = profile.names?.[0]?.displayName || "No name";
      logger.info(`${chalk.cyan("Name:")} ${name}`);

      if (profile.emailAddresses?.[0]) {
        logger.info(`${chalk.cyan("Email:")} ${profile.emailAddresses[0].value}`);
      }

      if (profile.phoneNumbers?.[0]) {
        logger.info(`${chalk.cyan("Phone:")} ${profile.phoneNumbers[0].value}`);
      }

      if (profile.organizations?.[0]) {
        logger.info(`${chalk.cyan("Organization:")} ${profile.organizations[0].name}`);
        if (profile.organizations[0].title) {
          logger.info(`${chalk.cyan("Job Title:")} ${profile.organizations[0].title}`);
        }
      }
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to fetch profile");
    throw error;
  }
}

async function getStats(contactsService: ContactsService, args: string[]) {
  const { values } = parseArgs({
    args,
    options: { format: { type: "string", short: "f", default: "table" } },
  });
  const json = contactJsonFormat(values.format);
  const spinner = ora("Fetching contact statistics...").start();
  try {
    const contacts = await contactsService.listAllContacts();
    const groups = await contactsService.getContactGroups();
    const savedContacts = contacts.filter(isSavedContact).length;
    const reachable = (contact: Person) => Boolean(
      contact.emailAddresses?.some(({ value }) => value?.trim()) ||
      contact.phoneNumbers?.some(({ value }) => value?.trim())
    );
    const stats = {
      totalContacts: contacts.length,
      savedContacts,
      contactsOutsideMainList: contacts.length - savedContacts,
      totalGroups: groups.length,
      contactsWithEmails: contacts.filter((c) => c.emailAddresses?.some(({ value }) => value?.trim())).length,
      contactsWithPhones: contacts.filter((c) => c.phoneNumbers?.some(({ value }) => value?.trim())).length,
      contactsWithPhotos: contacts.filter((c) => c.photos?.some((photo) => photo.url && photo.default !== true)).length,
      contactsWithoutEmailOrPhone: contacts.filter((c) => !reachable(c)).length,
      contactsWithDetailsButNoIdentity: contacts.filter((c) => reachable(c) &&
        !c.names?.some(({ displayName, givenName, familyName }) => displayName?.trim() || givenName?.trim() || familyName?.trim()) &&
        !c.nicknames?.some(({ value }) => value?.trim()) &&
        !c.organizations?.some(({ name }) => name?.trim())).length,
    };

    spinner.succeed("Statistics fetched successfully");
    if (json) {
      await writeContactJson(stats);
    } else {
      printSectionHeader("\nContact Statistics:");
      logger.info(`${chalk.cyan("Total Contacts:")} ${stats.totalContacts}`);
      logger.info(`${chalk.cyan("Saved Contacts (My Contacts):")} ${stats.savedContacts}`);
      logger.info(`${chalk.cyan("Outside My Contacts:")} ${stats.contactsOutsideMainList}`);
      logger.info(`${chalk.cyan("Total Groups:")} ${stats.totalGroups}`);
      logger.info(`${chalk.cyan("Contacts with Email:")} ${stats.contactsWithEmails}`);
      logger.info(`${chalk.cyan("Contacts with Phone:")} ${stats.contactsWithPhones}`);
      logger.info(`${chalk.cyan("Contacts with Non-default Photo:")} ${stats.contactsWithPhotos}`);
      logger.info(`${chalk.cyan("Contacts without Email or Phone:")} ${stats.contactsWithoutEmailOrPhone}`);
      logger.info(`${chalk.cyan("Contacts with Email or Phone but No Name, Nickname or Organization:")} ${stats.contactsWithDetailsButNoIdentity}`);
    }
  } catch (error: unknown) {
    spinner.fail("Failed to fetch statistics");
    throw error;
  }
}

async function mergeContacts(contactsService: ContactsService, args: string[]) {
  const { values, positionals: [target, ...sources] } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      confirm: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "if-match": { type: "string" },
      "keep-photo": { type: "string" },
      format: { type: "string", short: "f", default: "table" },
    },
  });
  const json = contactJsonFormat(values.format);
  if (!target || sources.length === 0) {
    throw new ArgumentError("Select a target and at least one source contact");
  }
  if (values.confirm && values["dry-run"]) {
    throw new ArgumentError("Use either --dry-run or --confirm");
  }
  if (values["if-match"] === "") throw new ArgumentError("Supply a version for --if-match");
  const keepPhoto = values["keep-photo"]?.trim();
  if (keepPhoto === "") throw new ArgumentError("Supply a contact ID for --keep-photo");

  const dryRun = !values.confirm;
  const spinner = ora(dryRun ? "Previewing contact merge..." : "Copying contact details...").start();
  try {
    const result = await contactsService.mergeContacts(sources, target, {
      dryRun,
      ifMatch: values["if-match"],
      ...(keepPhoto === undefined ? {} : { keepPhoto }),
    });
    const { photo } = result;
    const addedDetails = Object.keys(result.additions).length > 0;
    let status = "The target already contains these details";
    if (dryRun) status = "Merge preview ready";
    else if (photo.action === "copy") status = addedDetails ? "Contact details and photo copied" : "Contact photo copied";
    else if (addedDetails) status = "Contact details copied";
    spinner.succeed(status);
    if (json) {
      await writeContactJson(result);
    } else {
      logger.info(`Target: ${result.target}`);
      logger.info(`Sources kept: ${result.sources.join(", ")}`);
      if (result.etag) logger.info(`ETag: ${result.etag}`);
      for (const [field, entries] of Object.entries(result.additions)) {
        logger.info(`${field}: ${entries.length} item(s) ${dryRun ? "to add" : "added"}`);
      }
      if (photo.conflict) {
        logger.info("These contacts have different saved photos.");
        for (const { role, resourceName, displayName } of photo.candidates) {
          const contact = displayName ? `${displayName} (${resourceName})` : resourceName;
          logger.info(`  ${role === "target" ? "Target" : "Source"} ${contact}`);
        }
      }
      if (photo.requiresChoice) {
        logger.info("Choose a photo with --keep-photo <contact-id> before confirming the merge.");
      } else if (photo.action === "copy" && photo.selectedResourceName) {
        logger.info(dryRun ? `Photo to copy from ${photo.selectedResourceName}` : `Photo copied from ${photo.selectedResourceName}`);
      } else if (photo.selectedResourceName) {
        logger.info(`Keeping the photo from ${photo.selectedResourceName}`);
      }
    }
  } catch (error: unknown) {
    spinner.fail("Failed to merge contacts");
    throw error;
  }
}

function parseContactLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new ArgumentError("Maximum contacts must be a positive integer");
  }
  return limit;
}

function contactJsonFormat(format: string): boolean {
  if (format !== "table" && format !== "json") throw new ArgumentError("--format must be table or json");
  return format === "json";
}

function writeContactJson(value: unknown): Promise<void> {
  // A piped address book can exceed the stdout buffer. Wait for the write
  // callback so the command cannot finish while part of the JSON is queued.
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n", (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function findDuplicates(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Searching for duplicate contacts...").start();
  try {
    const { values } = parseArgs({
      args,
      options: {
        criteria: { type: "string", short: "c" },
        threshold: { type: "string", short: "t" },
        "max-results": { type: "string", short: "n" },
        "show-details": { type: "boolean" },
        format: { type: "string", short: "f", default: "table" },
      },
    });
    const json = contactJsonFormat(values.format);
    if (values.threshold !== undefined && !/^\d+(?:\.\d+)?$/.test(values.threshold)) {
      throw new ArgumentError("--threshold must be a number between 0 and 100");
    }

    const result = await contactsService.findDuplicates({
      criteria: values.criteria?.split(",").map((criterion) => criterion.trim()),
      threshold: values.threshold === undefined ? undefined : Number(values.threshold),
      maxResults: parseContactLimit(values["max-results"]),
    });

    spinner.succeed(
      `Found ${result.totalDuplicates} matching group(s) in ${result.totalContacts} contact(s)`
    );

    if (result.totalDuplicates === 0 && !json) {
      logger.info("No matches found with the selected criteria.");
      return;
    }

    const assessmentLabels = {
      "identifier-and-name": "Shared identifier + similar names",
      "identifier-only": "Shared identifier",
      "name-only": "Similar names",
    };
    if (json) {
      await writeContactJson(result);
    } else if (values["show-details"]) {
      // Detailed format
      printSectionHeader("\nDuplicate Analysis:");
      logger.info(`${chalk.cyan("Total Contacts Analyzed:")} ${result.totalContacts}`);
      logger.info(`${chalk.cyan("Duplicate Groups Found:")} ${result.totalDuplicates}`);
      logger.info("");

      result.duplicates.forEach((group, index) => {
        logger.info(
          chalk.bold(
            `\n${index + 1}. ${group.type.toUpperCase()} Match`
          )
        );
        logger.info(`${chalk.cyan("Match Value:")} ${group.value}`);
        logger.info(
          `${chalk.cyan("Evidence:")} ${assessmentLabels[group.assessment]}`
        );
        logger.info(`${chalk.cyan("Contacts:")} ${group.contacts.length}`);
        logger.info("─".repeat(60));

        group.contacts.forEach((contact, contactIndex) => {
          const name = contact.names?.[0]?.displayName || "No name";
          logger.info(`  ${contactIndex + 1}. ${chalk.yellow(name)}`);
          logger.info(`     ${chalk.gray("Resource:")} ${contact.resourceName}`);
          if (contact.emailAddresses?.[0]) {
            logger.info(
              `     ${chalk.gray("Email:")} ${contact.emailAddresses[0].value}`
            );
          }
          if (contact.phoneNumbers?.[0]) {
            logger.info(
              `     ${chalk.gray("Phone:")} ${contact.phoneNumbers[0].value}`
            );
          }
          if (contact.organizations?.[0]) {
            logger.info(
              `     ${chalk.gray("Org:")} ${contact.organizations[0].name}`
            );
          }
        });
      });
    } else {
      // Table format
      logger.info(chalk.bold("\nGroups to Review:"));
      logger.info("─".repeat(100));
      logger.info(
        `${chalk.cyan("Type".padEnd(8))} ${chalk.cyan("Match Value".padEnd(25))} ${chalk.cyan("Evidence".padEnd(34))} ${chalk.cyan("Count".padEnd(8))} ${chalk.cyan("Contacts")}`
      );
      logger.info("─".repeat(100));

      result.duplicates.forEach((group) => {
        const type = group.type.padEnd(8);
        const value = group.value.substring(0, 24).padEnd(25);
        const evidence = assessmentLabels[group.assessment].padEnd(34);
        const count = group.contacts.length.toString().padEnd(8);
        const names = group.contacts
          .map((c) => c.names?.[0]?.displayName || "No name")
          .join(", ")
          .substring(0, 40);

        logger.info(
          `${chalk.yellow(type)} ${chalk.white(value)} ${chalk.green(evidence)} ${chalk.blue(count)} ${chalk.gray(names)}`
        );
      });

      logger.info(
        `\n${chalk.yellow("💡 Use --show-details to see full contact information for each group")}`
      );
    }

  } catch (error: unknown) {
    spinner.fail("Failed to search for duplicates");
    throw error;
  }
}

async function findMissingNames(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Finding contacts with missing names...").start();
  try {
    const options: { maxResults: number; format: string } = {
      maxResults: 100,
      format: "table",
    };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-n" || arg === "--max-results") {
        const value = args[++i]!;
        if (value) options.maxResults = parseInt(value, 10);
      } else if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const result = await contactsService.findContactsWithMissingNames({
      pageSize: options.maxResults,
    });

    spinner.succeed(
      `Found ${result.contactsWithIssues} contact(s) with missing names`
    );

    if (result.contactsWithIssues === 0 && options.format !== "json") {
      logger.info(
        chalk.green("\n🎉 All contacts have proper names!")
      );
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else {
      logger.info(chalk.bold("\nContacts with Missing Names:"));
      logger.info("─".repeat(100));

      result.contacts.forEach((contact, index) => {
        logger.info(`\n${index + 1}. ${chalk.cyan(contact.displayName)}`);
        logger.info(`   ${chalk.gray("Resource:")} ${contact.resourceName}`);
        logger.info(`   ${chalk.gray("Email:")} ${contact.email || "N/A"}`);
        logger.info(`   ${chalk.gray("Phone:")} ${contact.phone || "N/A"}`);
        logger.info(`   ${chalk.red("Issue:")} ${contact.issueType}`);

        if (contact.surnameHints.length > 0) {
          logger.info(`   ${chalk.yellow("Surname Hints:")}`);
          contact.surnameHints.forEach((hint) => {
            logger.info(`     • ${hint}`);
          });
        }
      });

      logger.info(
        chalk.yellow(
          "\n💡 Use the update command to fix these names with proper first/last names"
        )
      );
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to find missing names");
    throw error;
  }
}

async function analyzeGenericNames(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Analyzing contacts with generic names...").start();
  try {
    const options: { maxResults: number; format: string } = {
      maxResults: 100,
      format: "table",
    };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-n" || arg === "--max-results") {
        const value = args[++i]!;
        if (value) options.maxResults = parseInt(value, 10);
      } else if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const result = await contactsService.findContactsWithGenericNames({
      pageSize: options.maxResults,
    });

    spinner.succeed(
      `Found ${result.contactsWithGenericNames} contact(s) with generic names`
    );

    if (result.contactsWithGenericNames === 0 && options.format !== "json") {
      logger.info(
        chalk.green("\n🎉 No contacts with generic names found!")
      );
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else {
      logger.info(chalk.bold("\nContacts with Generic Surnames:"));
      logger.info("─".repeat(100));

      result.contacts.forEach((contact, index) => {
        logger.info(`\n${index + 1}. ${chalk.cyan(contact.displayName)}`);
        logger.info(`   ${chalk.gray("Resource:")} ${contact.resourceName}`);
        logger.info(`   ${chalk.gray("Email:")} ${contact.email || "N/A"}`);
        logger.info(`   ${chalk.gray("Phone:")} ${contact.phone || "N/A"}`);
        logger.info(`   ${chalk.gray("Organization:")} ${contact.organization || "N/A"}`);

        if (contact.surnameHints.length > 0) {
          logger.info(`   ${chalk.yellow("Surname Suggestions:")}`);
          contact.surnameHints.forEach((hint) => {
            logger.info(`     • ${hint}`);
          });
        }
      });

      logger.info(
        chalk.yellow(
          "\n💡 Use the update command to fix these names with better surnames"
        )
      );
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to analyze generic names");
    throw error;
  }
}

async function analyzeImportedContacts(contactsService: ContactsService, args: string[]) {
  const spinner = ora("Analyzing imported contacts...").start();
  try {
    const options: { maxResults: number; format: string } = {
      maxResults: 100,
      format: "table",
    };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-n" || arg === "--max-results") {
        const value = args[++i]!;
        if (value) options.maxResults = parseInt(value, 10);
      } else if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const result = await contactsService.analyzeImportedContacts({
      pageSize: options.maxResults,
    });

    spinner.succeed(
      `Found ${result.importedContacts} potential imported contact(s)`
    );

    if (result.importedContacts === 0 && options.format !== "json") {
      logger.info(
        chalk.green("\n🎉 No problematic imported contacts found!")
      );
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else {
      logger.info(chalk.bold("\nImported Contacts Analysis:"));
      logger.info("─".repeat(100));

      // Group by issue type
      const groupedContacts: Record<string, typeof result.contacts> = {};
      result.contacts.forEach((contact) => {
        if (!groupedContacts[contact.issueType]) {
          groupedContacts[contact.issueType] = [];
        }
        groupedContacts[contact.issueType]!.push(contact);
      });

      Object.keys(groupedContacts).forEach((issueType) => {
        logger.info(
          chalk.yellow(
            `\n${issueType} (${groupedContacts[issueType]!.length} contacts):`
          )
        );
        groupedContacts[issueType]!.forEach((contact, index) => {
          const confidence = `${contact.confidence}%`;
          logger.info(
            `  ${(index + 1).toString().padEnd(3)} ${chalk.cyan(contact.displayName.padEnd(30))} ${chalk.gray(`[${confidence}]`)}`
          );
          logger.info(`      ${chalk.gray("Email:")} ${contact.email || "N/A"}`);
          logger.info(`      ${chalk.gray("Resource:")} ${contact.resourceName}`);
        });
      });

      logger.info(
        chalk.yellow(
          "\n💡 Consider cleaning up these contacts or organizing them into appropriate groups"
        )
      );
    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to analyze imported contacts");
    throw error;
  }
}

async function detectMarketing(contactsService: ContactsService, args: string[]) {
  if (args.some((arg) => ["--cleanup", "--delete", "--confirm"].includes(arg))) {
    throw new ArgumentError("Marketing detection is review-only. Delete reviewed contact IDs with the delete command.");
  }
  const spinner = ora("Detecting marketing contacts...").start();
  try {
    const options: {
      maxResults: number;
      format: string;
    } = {
      maxResults: 200,
      format: "table",
    };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;

      if (arg === "-n" || arg === "--max-results") {
        const value = args[++i]!;
        if (value) options.maxResults = parseInt(value, 10);
      } else if (arg === "-f" || arg === "--format") {
        const value = args[++i]!;
        if (value) options.format = value;
      }
    }

    const result = await contactsService.detectMarketingContacts({
      pageSize: options.maxResults,
    });

    spinner.succeed(
      `Found ${result.marketingContacts} marketing contact(s)`
    );

    if (result.marketingContacts === 0 && options.format !== "json") {
      logger.info(
        chalk.green("\n🎉 No marketing contacts found!")
      );
      process.exit(0);
    }

    if (options.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else {
      logger.info(chalk.bold("\nDetected Marketing Contacts:"));
      logger.info("─".repeat(120));
      logger.info(
        `${chalk.cyan("Name".padEnd(25))} ${chalk.cyan("Email".padEnd(35))} ${chalk.cyan("Confidence".padEnd(12))} ${chalk.cyan("Reasons")}`
      );
      logger.info("─".repeat(120));

      result.contacts.forEach((contact) => {
        const name = contact.displayName.substring(0, 24).padEnd(25);
        const email = (contact.email || "No email").substring(0, 34).padEnd(35);
        const confidence = `${contact.confidence}%`.padEnd(12);
        const reasons = contact.detectionReasons.join("; ");

        logger.info(
          `${chalk.yellow(name)} ${chalk.white(email)} ${chalk.red(confidence)} ${chalk.gray(reasons)}`
        );
      });

    }

    process.exit(0);
  } catch (error: unknown) {
    spinner.fail("Failed to detect marketing contacts");
    throw error;
  }
}
