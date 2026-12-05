#!/usr/bin/env node
declare const __BUILD_TIME__: string | undefined;

import { handleMailCommand } from "./commands/mail.ts";
import { handleCalCommand } from "./commands/cal.ts";
import { handleContactsCommand } from "./commands/contacts.ts";
import { handleAccountsCommand } from "./commands/accounts.ts";
import { handleDriveCommand } from "./commands/drive.ts";
import { handleSheetsCommand } from "./commands/sheets.ts";
import { handleDocsCommand } from "./commands/docs.ts";
import { handleSlidesCommand } from "./commands/slides.ts";
import { CommandRegistry } from "./commands/registry.ts";
import { normalizeArgs, parseAccount } from "./utils/args.ts";
import { logServiceError } from "./utils/command-error-handler.ts";
import { logger } from "./utils/logger.ts";

const accountHelp = "  --account <email>       Use a specific Google account (default: \"default\")";

function printHelp() {
  console.log(`
gwork - Swiss Army knife for Google Workspace

Usage:
  gwork <command> [options]

Commands:
  mail           Gmail operations
  cal            Google Calendar operations
  contacts       Google Contacts operations
  drive          Google Drive operations
  sheets         Google Sheets operations
  docs           Google Docs operations
  slides         Google Slides operations
  accounts       Manage configured Google accounts

Options:
  -h, --help              Show this help message
  -v, --version           Show version
${accountHelp}

Examples:
  gwork mail --help
  gwork cal --help
  gwork contacts --help
  gwork cal list --account matt@example.com
  gwork --help
`);
}

function printMailHelp() {
  console.log(`
gwork mail - Gmail operations

Usage:
  gwork mail <command> [options]

Commands:
  labels                                  List all Gmail labels
  messages [options]                      List messages with various filters
  get <messageId>                         Get a specific message by ID
  search <query>                          Search messages with Gmail search syntax
  stats                                   Show Gmail account statistics
  threads [options]                       List email threads/conversations
  thread <threadId>                       Get a specific thread/conversation
  unread [options]                        List unread messages
  starred [options]                       List starred messages
  important [options]                     List important messages
  drafts [options]                        List draft messages
  attachments <messageId>                 List attachments in a message
  download <messageId> <attachmentId>     Download an attachment from a message
  delete <messageId>                      Delete a specific message by ID
  delete-query <query>                    Delete messages matching a search query
  archive <messageId>                     Archive a specific message by ID
  archive-query <query>                   Archive messages matching a search query
  archive-many <messageIds...>            Archive multiple messages by their IDs
  unarchive <messageId>                   Unarchive a specific message by ID
  unarchive-query <query>                 Unarchive messages matching a search query
  unarchive-many <messageIds...>          Unarchive multiple messages by their IDs
  add-label <messageId> <labelName>       Add a label to a specific message
  remove-label <messageId> <labelName>    Remove a label from a specific message
  mark-read <messageId>                   Mark a specific message as read
  mark-unread <messageId>                 Mark a specific message as unread
  star <messageId>                        Star a specific message
  unstar <messageId>                      Remove star from a specific message
  create-label <labelName>                Create a new Gmail label
  delete-label <labelId>                  Delete a Gmail label
  send [options]                          Compose and send an email

Options:
  -h, --help                              Show this help message
${accountHelp}
  --max-results <number>                  Maximum number of results to return (default: 10)
  --json                                  Structured output for get and attachments
  --format <plain|html|auto>              Body format for get and thread (default: auto)
  --raw                                   Preserve HTML markup in get and thread
  --counts                                Include label counts (one extra request per label)

Send options:
  --to <address>                          Recipient (repeatable)
  --cc <address>                          CC recipient (repeatable)
  --bcc <address>                         BCC recipient (repeatable)
  --subject <text>                        Email subject
  --body <text>                           Plain-text body
  --body-file <path>                      Read body from file (plain text or HTML)
  --html                                  Treat body as HTML
  --attach <path>                         Attach a file (repeatable)
  --reply-to <messageId>                  Send as a reply to an existing message

Examples:
  gwork mail messages
  gwork mail messages --account work@example.com
  gwork mail search "from:example@gmail.com"
  gwork mail unread
  gwork mail stats
  gwork mail send --to alice@example.com --subject "Hello" --body "Hi there"
  gwork mail send --to alice@example.com --subject "Report" --body-file report.html --html --attach report.pdf
`);
}

function printCalHelp() {
  console.log(`
gwork cal - Google Calendar operations

Usage:
  gwork cal <command> [options]

Commands:
  list [options]                          List events from a calendar
  get <calendarId> <eventId>              Get details of a specific event
  create <calendarId>                     Create a new event
  update <calendarId> <eventId>           Update an existing event
  delete <calendarId> <eventId>           Delete an event
  calendars [options]                     List available calendars
  search <query>                          Search for events
  freebusy <start> <end>                  Get free/busy information for a time range
  create-calendar <title>                 Create a new calendar
  bulk-update <calendarId>                Bulk update events matching criteria
  duplicate <calendarId> <eventId>        Duplicate an existing event
  stats [options]                         Get calendar statistics
  update-recurring <calendarId> <eventId> Update all instances of a recurring event
  export <calendarId>                     Export events to file (iCal, CSV, or JSON)
  batch-create <calendarId>               Create multiple events from a JSON file or stdin
  reminders <calendarId> <eventId>        Manage event reminders
  check-conflict <calendarId>             Check for scheduling conflicts
  quick [options]                         Quick actions for common operations
  compare <calendarId1> <calendarId2>     Compare events between two calendars
  color [calendarId] [eventId]            Set event color or list available colors
  recurrence [options]                    Work with recurrence rules
  create-recurring <calendarId>           Create a recurring event using rrule.js
  recurrence-info <calendarId> <eventId>  Show recurrence information for an event
  date [options]                          Date utilities and formatting

Options:
  -h, --help                              Show this help message
${accountHelp}

Examples:
  gwork cal list
  gwork cal list --account work@example.com
  gwork cal calendars
  gwork cal search "meeting"
  gwork cal stats
`);
}

function printContactsHelp() {
  console.log(`
gwork contacts - Google Contacts operations

Usage:
  gwork contacts <command> [options]

Basic Commands:
  list [--all | -n <limit>] [--scope saved|connections]
                                              List contacts (default: first 50 connections)
  get <resourceName>                          Get a specific contact
  search <query>                              Search contacts
  find-email <email>                          Find contact by email
  find-name <name>                            Find contact by name
  create [options]                            Create a new contact
  update <resourceName> [options] --confirm   Update using paired old/new field values
  delete <resourceName> --confirm             Delete a contact

Group Management:
  groups                                      List contact groups
  group-contacts <groupResourceName>          List contacts in a group
  create-group <name> --confirm               Create a contact group
  delete-group <resourceName> --confirm       Delete a contact group
  add-to-group <group> <contacts...> --confirm
  remove-from-group <group> <contacts...> --confirm

Batch Operations:
  batch-create <jsonFile> --confirm           Create multiple contacts
  batch-delete <resourceName...> --confirm    Delete multiple contacts

Advanced:
  profile                                     Get your profile information
  stats [--format json]                       Show connection and My Contacts counts
  duplicates [options]                        Scan all connections for shared contact details
  merge <target> <source...> [--dry-run | --confirm] [--keep-photo <contact-id>]
                                              Preview or copy details into the target and keep sources
  find-missing-names                          Find contacts with missing names
  analyze-generic-names                       Find contacts with generic names
  analyze-imported                            Analyze imported contacts
  detect-marketing [options]                  Find marketing candidates for review

Options:
  -h, --help                                  Show this help message
${accountHelp}

Examples:
  gwork contacts list -n 100
  gwork contacts list --all --scope saved --format json
  gwork contacts list --account work@example.com
  gwork contacts search "john"
  gwork contacts find-email "john@example.com"
  gwork contacts create --first-name John --last-name Doe --email john@example.com --confirm
  gwork contacts update people/123 --old-email old@example.com --email new@example.com --confirm
  Update fields: first-name, last-name, email, phone, organization, job-title.
  Each --<field> requires --old-<field>; use an empty old value for an unset field.
  --dry-run validates and previews without writing (no --confirm needed).
  --if-match <etag> requires the top-level etag from get --format json or a preview.
  --format json returns JSON on stdout, with progress/authentication messages on stderr.
  gwork contacts profile
  gwork contacts stats
  gwork contacts duplicates --criteria email,phone,name --show-details
  gwork contacts merge people/123 people/456 --dry-run --format json
  gwork contacts merge people/123 people/456 --confirm --keep-photo people/456
  Different saved photos require --keep-photo with the ID of the card whose photo you want.
`);
}

function printDriveHelp() {
  console.log(`
gwork drive - Google Drive operations

Usage:
  gwork drive <command> [options]

Commands:
  list [options]                  List files and folders
  get <fileId>                    Get metadata for a specific file
  search <query>                  Search files using Drive query syntax
  download <fileId>               Download a file (Sheets: --format csv|tsv|xlsx|pdf)
  upload <path>                   Upload a local file to Drive
  delete <fileId> --confirm       Delete a file
  mkdir <name>                    Create a new folder
  move <fileId> <folderId>        Move a file to a folder
  share <fileId>                  View sharing permissions
  stats                           Show Drive storage usage

Options:
  -h, --help                      Show this help message
${accountHelp}
  --max-results <number>          Maximum number of results to return (default: 10)
  --folder <folderId>             Filter by folder / set parent folder
  --output <path>                 Destination path for download
  --format <csv|tsv|xlsx|pdf>     Export format for Google Sheets (default: xlsx)
  --name <name>                   Override file name for upload

Examples:
  gwork drive list
  gwork drive list --account work@example.com
  gwork drive list --max-results 25
  gwork drive search "quarterly report"
  gwork drive get <fileId>
  gwork drive download <fileId>
  gwork drive download <fileId> --output ./report.pdf
  gwork drive download <fileId> --format csv
  gwork drive upload ./report.pdf --name "Q4 Report"
  gwork drive mkdir "Projects"
  gwork drive move <fileId> <folderId>
  gwork drive share <fileId>
  gwork drive stats
`);
}

function printSheetsHelp() {
  console.log(`
gwork sheets - Google Sheets operations

Usage:
  gwork sheets <command> [options]

Commands:
  list <fileId>                     List sheets/tabs in a spreadsheet
  get <fileId>                      Get spreadsheet metadata
  read <fileId> [range]             Read and display cell data
  export <fileId>                   Export sheet data as CSV
  append <fileId> <range> <values>  Append rows to a sheet

Options:
  -h, --help                        Show this help message
${accountHelp}

Read options:
  --format <table|csv|json>         Output format (default: table)
  --no-header                       Don't treat first row as header

Export options:
  --sheet <name>                    Sheet/tab name to export (default: first sheet)
  --output <path>                   Write to file instead of stdout

Examples:
  gwork sheets list <fileId>
  gwork sheets list <fileId> --account work@example.com
  gwork sheets read <fileId>
  gwork sheets read <fileId> "Sheet1!A1:D10"
  gwork sheets read <fileId> --format csv
  gwork sheets read <fileId> --format json
  gwork sheets export <fileId> --output data.csv
  gwork sheets export <fileId> --sheet "Sheet2" --output sheet2.csv
  gwork sheets append <fileId> "Sheet1!A:D" "Alice,30,NYC" "Bob,25,LA"
  gwork sheets append <fileId> "Sheet1!A:C" '["New York, NY","10001","US"]'
`);
}

function printDocsHelp() {
  console.log(`
gwork docs - Google Docs operations

Usage:
  gwork docs <command> [options]

Commands:
  get <fileId>                      Get document metadata
  read <fileId>                     Read and display document content as text
  create <title>                    Create a new document
  write <fileId> <text>              Append text to a document

Options:
  -h, --help                        Show this help message
${accountHelp}

Read options:
  --headers                         Show only headings (table of contents)
  --format <text|json>              Output format (default: text)

Examples:
  gwork docs get <fileId>
  gwork docs get <fileId> --account work@example.com
  gwork docs read <fileId>
  gwork docs read <fileId> --headers
  gwork docs read <fileId> --format json
  gwork docs create "Meeting notes"
  gwork docs write <fileId> "Follow-up notes"
`);
}

function printSlidesHelp() {
  console.log(`
gwork slides - Google Slides operations

Usage:
  gwork slides <command> [options]

Commands:
  get <fileId>                      Get presentation metadata
  list <fileId>                     List all slides with titles
  read <fileId>                     Read slide content and speaker notes
  create <title>                    Create a new presentation
  thumbnail <fileId> <slideNum>     Get thumbnail URL for a slide

Options:
  -h, --help                        Show this help message
${accountHelp}

Read options:
  --notes                           Show only slides with speaker notes
  --format <text|json>              Output format (default: text)

Examples:
  gwork slides get <fileId>
  gwork slides get <fileId> --account work@example.com
  gwork slides list <fileId>
  gwork slides read <fileId>
  gwork slides read <fileId> --notes
  gwork slides read <fileId> --format json
  gwork slides create "Quarterly Review"
  gwork slides thumbnail <fileId> 3
`);
}

function printAccountsHelp() {
  console.log(`
gwork accounts - Manage locally stored Google accounts

Usage:
  gwork accounts [list]
  gwork accounts remove <account> [--service <name>] [--confirm]
  gwork accounts prune [--include-test-fixtures] [--confirm]

Options:
  -h, --help                 Show this help message
  --verbose                  Show detailed token status when listing
  --service <name>           Remove only the exact account/service pair
  --confirm                  Apply the displayed removal plan (default: preview)
  --include-test-fixtures    Also prune services named test-<digits>

Prune selects rows with a blank account or empty scopes. Access-token expiry
alone does not select a row: its refresh token may still be usable.
Removal affects local tokens only; it does not revoke access at Google.

Examples:
  gwork accounts
  gwork accounts list --verbose
  gwork accounts remove work@example.com --service gmail
  gwork accounts remove work@example.com --service gmail --confirm
  gwork accounts prune
  gwork accounts prune --include-test-fixtures --confirm
`);
}

function printVersion() {
  const buildTime = typeof __BUILD_TIME__ !== "undefined" ? ` (built ${__BUILD_TIME__})` : "";
  console.log(`gwork version 0.3.2${buildTime}`);
}

async function handleMail(args: string[]) {
  // Check for help flag or no subcommand
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printMailHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printMailHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);

  // Extract account from subcommand args
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  // If --help/-h appears in subcommand args, show parent help (except 'send' which has its own)
  if (subcommand !== "send" && (filteredArgs.includes("--help") || filteredArgs.includes("-h"))) {
    printMailHelp();
    process.exit(0);
  }

  await handleMailCommand(subcommand, filteredArgs, account);
}

async function handleCal(args: string[]) {
  // Check for help flag or no subcommand
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printCalHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printCalHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);

  // Extract account from subcommand args
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  // If --help/-h appears in subcommand args, show parent help
  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printCalHelp();
    process.exit(0);
  }

  await handleCalCommand(subcommand, filteredArgs, account);
}

async function handleDrive(args: string[]) {
  // Check for help flag or no subcommand
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printDriveHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printDriveHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);

  // Extract account from subcommand args
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  // If --help/-h appears in subcommand args, show parent help
  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printDriveHelp();
    process.exit(0);
  }

  await handleDriveCommand(subcommand, filteredArgs, account);
}

async function handleSheets(args: string[]) {
  // Check for help flag or no subcommand
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printSheetsHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printSheetsHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);

  // Extract account from subcommand args
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  // If --help/-h appears in subcommand args, show parent help
  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printSheetsHelp();
    process.exit(0);
  }

  await handleSheetsCommand(subcommand, filteredArgs, account);
}

async function handleDocs(args: string[]) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printDocsHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printDocsHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printDocsHelp();
    process.exit(0);
  }

  await handleDocsCommand(subcommand, filteredArgs, account);
}

async function handleSlides(args: string[]) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printSlidesHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printSlidesHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printSlidesHelp();
    process.exit(0);
  }

  await handleSlidesCommand(subcommand, filteredArgs, account);
}

async function handleContacts(args: string[]) {
  // Check for help flag or no subcommand
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printContactsHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  if (!subcommand) {
    printContactsHelp();
    process.exit(0);
  }
  const subcommandArgs = args.slice(1);

  // Extract account from subcommand args
  const { account, args: filteredArgs } = parseAccount(subcommandArgs);

  // If --help/-h appears in subcommand args, show parent help
  if (filteredArgs.includes("--help") || filteredArgs.includes("-h")) {
    printContactsHelp();
    process.exit(0);
  }

  await handleContactsCommand(subcommand, filteredArgs, account);
}

async function main() {
  const args = normalizeArgs(process.argv.slice(2));

  // Extract and parse global flags
  const verbose = args.includes("--verbose");
  const quiet = args.includes("--quiet");

  // Configure logger with global flags
  logger.configure({ verbose, quiet });

  // Remove global flags from args for command processing
  const filteredArgs = args.filter(arg => arg !== "--verbose" && arg !== "--quiet");
  const command = filteredArgs[0];

  // Handle version flag at top level
  if (filteredArgs[0] === "--version" || filteredArgs[0] === "-v") {
    printVersion();
    process.exit(0);
  }

  // Handle help flag at top level (only if no command or just --help)
  if (!command || filteredArgs[0] === "--help" || filteredArgs[0] === "-h") {
    printHelp();
    process.exit(0);
  }

  // Pass remaining args to subcommands
  const commandArgs = filteredArgs.slice(1);

  await topLevelRegistry.execute(command, null, commandArgs);
}

const topLevelRegistry = new CommandRegistry<null>()
  .register("mail", (_svc, args) => handleMail(args))
  .register("cal", (_svc, args) => handleCal(args))
  .register("contacts", (_svc, args) => handleContacts(args))
  .register("drive", (_svc, args) => handleDrive(args))
  .register("sheets", (_svc, args) => handleSheets(args))
  .register("docs", (_svc, args) => handleDocs(args))
  .register("slides", (_svc, args) => handleSlides(args))
  .register("accounts", async (_svc, args) => {
    if (args.includes("--help") || args.includes("-h")) return printAccountsHelp();
    return handleAccountsCommand(args);
  });

main().catch((error) => {
  logServiceError(error);
  process.exit(1);
});
