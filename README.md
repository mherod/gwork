# gwork

Swiss Army knife for Google Workspace - A CLI tool for Gmail, Google Calendar, Contacts, and Google Drive.

## Installation

### From npm

```bash
npm install -g gwork
```

### From source

```bash
git clone https://github.com/mherod/gwork.git
cd gwork
bun install
bun run build
bun link
```

## Development

```bash
# Install dependencies
bun install

# Run in development mode
bun run dev

# Build for production
bun run build

# Test the CLI
gwork --help
gwork mail --help
gwork cal --help
gwork contacts --help
gwork drive --help
```

### Dependency updates and Dependabot

Commit both `bun.lock` (development and CI) and `pnpm-lock.yaml` (pnpm tooling)
when changing dependencies. npm remains a distribution channel; this repository
does not maintain `package-lock.json`.

After reviewing a Dependabot update on its feature branch, use Bun and pnpm
11.9.0 to regenerate and validate both lockfiles:

```bash
bun run lockfiles:sync
bun run lockfiles:check
git diff -- package.json bun.lock pnpm-lock.yaml
```

The sync command updates lockfiles without running package lifecycle scripts.
Review and commit its changes on the same PR, then run the normal tests, lint,
type check and build. Keep frozen installs enabled in CI: an outdated Bun
lockfile must be repaired before merging a dependency PR. CI also validates
the pnpm lockfile without replacing the Bun-installed dependency tree.

pnpm overrides live in `pnpm-workspace.yaml`, as required by
[pnpm's settings](https://pnpm.io/settings). Bun overrides remain in `package.json`.

### Native binding (pnpm / Node version changes)

Node uses `better-sqlite3` for token storage. Its native binding must match the
Node version running the CLI. After a missing-binding or ABI error, gwork tries
one repair using that exact Node executable, version, and architecture.

Repair requires an installed `node-gyp`, Python, and a C++ build toolchain. It
builds in a temporary directory and opens an in-memory database with the new
binding before replacing the installed file. A failed build or verification
leaves the existing binding intact; repair does not open your token database.
No package manager or automatic package download is used to find `node-gyp`.

If repair fails, install the missing build prerequisites and retry with the
intended Node executable. The error includes its path and version. From a
source checkout, `bun src/cli.ts <command>` uses Bun's built-in SQLite instead.

## Usage

```bash
gwork <command> [options]

Commands:
  mail           Gmail operations
  cal            Google Calendar operations
  contacts       Google Contacts operations
  drive          Google Drive operations
  accounts       Manage configured Google accounts

Options:
  -h, --help              Show help message
  -v, --version           Show version
  --account <email>       Use a specific Google account (default: "default")
  --verbose               Enable verbose output
  --quiet                 Suppress non-essential output

Examples:
  gwork mail --help
  gwork cal --help
  gwork contacts --help
  gwork drive --help
  gwork cal list --account work@example.com
```

## Setup

### Google API Credentials

To use calendar, Gmail, and Contacts features, you need OAuth2 credentials from Google Cloud Console:

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select an existing one
3. Enable the **Google Calendar API**, **Gmail API**, **People API**, and **Google Drive API**
4. Create OAuth2 credentials (Desktop app type)
5. Download credentials and save as `~/.credentials.json`
6. Run any `gwork cal`, `gwork mail`, `gwork contacts`, or `gwork drive` command to authenticate

**On first run**, the CLI will display a friendly setup guide if credentials are missing, walking you through the process step-by-step.

Desktop OAuth clients automatically select a free callback port when their
configured port is occupied. Set `GWORK_OAUTH_PORT=4567` to require a particular
port, or `GWORK_OAUTH_PORT=0` to request an available port immediately. Web clients
require an exact registered redirect URI: overrides must select a URI listed in
the credentials file, and occupied ports must be freed.

### Token Management

Tokens are securely stored in a local SQLite database at `~/.gwork_tokens.db`:
- **Multi-account support**: Store tokens for multiple Google accounts (default, work, personal, etc.)
- **Automatic refresh**: Tokens are automatically refreshed before expiry
- **Per-account**: Each account has independent access and refresh tokens

**Using different accounts:**
```bash
# Use the default account (implicit)
gwork cal list

# Use a specific account
gwork cal list --account work@example.com
gwork mail messages -n 10 --account personal@example.com

# View all stored tokens
bun run src/scripts/list-tokens.ts
```

When you use the `--account` flag, the CLI will authenticate with that account (if not already authenticated) and store the token separately. You can easily switch between accounts.

### Account cleanup

`gwork accounts` and `gwork accounts list` show stored accounts. A refreshable
token remains usable even when its access token has expired. Use `--verbose`
for detailed status.

Removal and pruning show a preview unless you add `--confirm`:

```bash
gwork accounts remove work@example.com --service gmail
gwork accounts remove work@example.com --service gmail --confirm
gwork accounts prune
gwork accounts prune --include-test-fixtures --confirm
```

Remove matches the exact account; omit `--service` to select all its services.
Prune selects blank accounts or empty scopes. `--include-test-fixtures` also
selects service names matching `test-<digits>`. Access-token expiry alone never
selects a row. These commands delete local token rows without revoking access
at Google or affecting other accounts.

## Commands

See [FEATURES.md](FEATURES.md) for complete feature list and implementation status.

### Mail (Gmail) - 30 Commands

**Core Operations:**
```bash
gwork mail labels                           # List all labels
gwork mail labels --counts                  # Include message/unread counts (extra request per label)
gwork mail messages -n 20                   # List 20 most recent messages
gwork mail get <messageId>                  # Get full message details
gwork mail get <messageId> --raw            # Preserve HTML markup for debugging
gwork mail search "from:example@gmail.com"  # Search messages
gwork mail stats                            # Gmail statistics
```

Label counts report individual messages. Gmail's conversation view may show fewer rows when it groups messages into threads.

**Quick Filters:**
```bash
gwork mail unread                # Unread messages
gwork mail starred               # Starred messages
gwork mail important             # Important messages
gwork mail drafts                # Draft messages
```

**Threads:**
```bash
gwork mail threads               # List threads
gwork mail thread <threadId>     # Get thread details
```

**Message Actions:**
```bash
gwork mail delete <messageId>              # Delete message
gwork mail archive <messageId>             # Archive message
gwork mail mark-read <messageId>           # Mark as read
gwork mail star <messageId>                # Star message
gwork mail add-label <messageId> <label>   # Add label
```

**Batch Operations:**
```bash
gwork mail delete-query "subject:newsletter"  # Delete matching messages
gwork mail archive-query "older_than:1y"      # Archive old messages
gwork mail archive-many <id1> <id2> <id3>     # Archive multiple
```

**Attachments:**
```bash
gwork mail attachments <messageId>                    # List attachments
gwork mail attachments <messageId> --json             # JSON attachment metadata
gwork mail get <messageId> --json                     # Headers and recursive MIME body parts
gwork mail download <messageId> <attachmentId> output.pdf  # Download
```

**Send Email:**
```bash
gwork mail send --to alice@example.com --subject "Hello" --body "Hi there"
gwork mail send --to alice@example.com --subject "Report" --body-file report.html --html
gwork mail send --to alice@example.com --subject "Files" --attach report.pdf --attach data.csv
gwork mail send --to alice@example.com --reply-to <messageId> --body "Thanks!"
```

**Label Management:**
```bash
gwork mail create-label "Work" --color "#ff0000"  # Create label
gwork mail delete-label <labelId>                 # Delete label
```

### Calendar (Google Calendar) - 24 Commands

**List Events:**
```bash
gwork cal list                       # List upcoming events
gwork cal list --today               # Today's events
gwork cal list --range this-week     # This week's events
gwork cal list -n 20                 # Show 20 events
gwork cal list --location "Office"   # Filter by location
gwork cal list --attendee "john@"    # Filter by attendee
gwork cal list -f json               # Output as JSON
```

**Manage Events:**
```bash
# Get event details
gwork cal get <calendarId> <eventId>

# Create event
gwork cal create primary --title "Meeting" --start "2025-12-20T14:00:00" \
  --location "Office" --attendees "alice@gmail.com,bob@gmail.com"

# Update event
gwork cal update primary <eventId> --title "Updated Meeting"

# Delete event
gwork cal delete primary <eventId> --confirm

# Search events
gwork cal search "meeting"
```

**Quick Actions:**
```bash
gwork cal quick --meeting "Team Sync"   # 1-hour meeting starting now
gwork cal quick --reminder "Call John"  # All-day reminder
gwork cal quick --block 2               # 2-hour focus time block
```

**Duplicate & Copy:**
```bash
gwork cal duplicate primary <eventId> --start "2025-12-21T10:00:00"
gwork cal duplicate primary <eventId> --calendar "work@group.calendar.google.com"
```

**Calendars:**
```bash
gwork cal calendars                  # List all calendars
gwork cal create-calendar "Work"     # Create new calendar
```

**Statistics & Analysis:**
```bash
gwork cal stats                      # Calendar statistics
gwork cal stats --days 60            # Stats for next 60 days
gwork cal freebusy <start> <end>     # Check free/busy times
gwork cal check-conflict primary --start "2025-12-20T14:00:00" --end "2025-12-20T15:00:00"
gwork cal compare primary "work@group.calendar.google.com" --days 30
```

**Export & Import:**
```bash
gwork cal export primary --format json --output events.json --days 30
gwork cal export primary --format csv --output events.csv
gwork cal export primary --format ical --output events.ics
gwork cal batch-create primary --file events.json --confirm
```

**Bulk Operations:**
```bash
gwork cal bulk-update primary --query "meeting" --location "Remote" --dry-run
gwork cal bulk-update primary --query "meeting" --location "Remote" --confirm
```

**Reminders:**
```bash
gwork cal reminders primary <eventId> --list
gwork cal reminders primary <eventId> --add 30           # 30 min before
gwork cal reminders primary <eventId> --remove 0         # Remove first
gwork cal reminders primary <eventId> --clear            # Clear all
gwork cal reminders primary <eventId> --default          # Use defaults
```

**Event Colors:**
```bash
gwork cal color --list                              # List available colors
gwork cal color primary <eventId> --set 9           # Set to Blueberry
```

**Recurring Events:**
```bash
# Create recurring event
gwork cal create-recurring primary --title "Weekly Meeting" \
  --start "2025-12-20T10:00:00" --freq WEEKLY --byday MO,WE,FR --count 10

# Update all instances
gwork cal update-recurring primary <eventId> --title "New Title" --confirm

# Show recurrence info
gwork cal recurrence-info primary <eventId> --occurrences 5

# Work with recurrence rules
gwork cal recurrence --parse "FREQ=DAILY;COUNT=10"
gwork cal recurrence --text "every weekday"
```

**Date Utilities:**
```bash
gwork cal date --format "2025-12-20" --relative     # Show relative time
gwork cal date --parse "tomorrow" --iso             # Convert to ISO
gwork cal date --add 7 --days                       # Add 7 days to now
```

### Contacts (Google Contacts) - 30+ Commands

**List & Search:**
```bash
gwork contacts list                           # List the first 50 connections
gwork contacts list -n 50                     # List 50 contacts
gwork contacts list --all                     # Follow every People API page
gwork contacts list --all --scope saved --format json
gwork contacts search "john"                  # Search by name
gwork contacts find-email "john@example.com"  # Find by email
gwork contacts get <resourceName>             # Get contact details
```

**Create & Update:**
```bash
# Create contact
gwork contacts create --first-name John --last-name Doe \
  --email john@example.com --phone "+1-555-1234" --confirm

# Update contact
gwork contacts update <resourceName> --old-email old@example.com --email new@example.com --confirm

# Delete contact
gwork contacts delete <resourceName> --confirm
```

Updates require `--old-<field>` alongside each new value: `first-name`, `last-name`,
`email`, `phone`, `organization`, or `job-title`. Values match exactly; a missing,
mismatched, or ambiguous old value aborts the entire update. Use `--old-phone ""`
to set a currently unset phone number. New values must be nonempty. Matching email
and phone entries are replaced individually, preserving other entries and labels.
The contact's version metadata is retained in the write, and only edited field
groups are sent. Existing scripts must supply the old values; `--confirm` is still required.

Preview an edit without writing or requiring confirmation:

```bash
gwork contacts update people/CONTACT_ID --old-job-title "Developer" \
  --job-title "Senior Developer" --dry-run --format json
```

The preview validates old values against a fresh read and returns `changes`,
`updatePersonFields`, and the contact's top-level `etag`. Apply the same edit with
`--confirm --if-match '<etag-from-preview>'` to require that reviewed version.
A stale ETag aborts both previews and writes; it does not replace the old-value
checks. Dry-run does not reserve the contact. Writes retain the source version
metadata from the validated read.

Contacts JSON output (`--format json` or `-f json`) goes to stdout; authentication
and progress messages go to stderr. Empty lists return `[]`. Updates also support
JSON output, returning the updated contact and its new version metadata.

**Group Management:**
```bash
gwork contacts groups                                # List all groups
gwork contacts create-group "Friends" --confirm     # Create group
gwork contacts group-contacts <groupResourceName>   # List group members
gwork contacts add-to-group <group> <contact1> <contact2> --confirm
gwork contacts remove-from-group <group> <contact> --confirm
```

**Batch Operations:**
```bash
# Create multiple contacts from JSON
gwork contacts batch-create contacts.json --confirm

# Delete multiple contacts
gwork contacts batch-delete <id1> <id2> <id3> --confirm
```

**Account & Analytics:**
```bash
gwork contacts profile                        # Your profile info
gwork contacts stats --format json            # Connection and My Contacts counts
```

The default scope includes every People API connection. Use `--scope saved` for
members of Google's My Contacts group, which backs the main Contacts list. Statistics
report both populations, along with the number of cards with no email or phone.
Photo counts exclude default avatars.

**Advanced Operations - Duplicate Detection:**
```bash
gwork contacts duplicates --show-details     # Review shared emails and phones
gwork contacts duplicates --criteria email,phone,name --threshold 85
gwork contacts merge <target> <source> --dry-run --format json
gwork contacts merge <target> <source> --confirm --if-match '<target-etag>'
gwork contacts merge <target> <source> --confirm --if-match '<target-etag>' --keep-photo <contact-id>
```

Duplicate scans read every page by default and check all saved email and phone
fields. Use `--max-results` to cap the number of cards scanned. The evidence
indicates whether cards share an identifier, have similar names, or both. JSON
retains the `confidence` field as a value-match score. An exact shared identifier
scores 100 even when it belongs to a switchboard, household, or role inbox.

A merge previews by default. With `--confirm`, gwork adds emails, phones, and
postal addresses to the target and keeps every source card. Source labels and
other source fields stay on those cards. Use the target ETag from the preview
to reject a changed target at confirmation time. The legacy `auto-merge`
command now lists candidates for review.

When the preview finds different saved custom photos, it lists the cards with
those photos and requires `--keep-photo <contact-id>` before a confirmed merge
can write. Use the target's ID to keep its photo, or a source's ID to copy that
source's photo to the target. Both full resource names and short IDs work. With
no conflict, gwork retains the target's current photo or default avatar unless
you choose a source photo. Source cards retain their own photos.

gwork compares saved photo references from Google. Images that look alike can
have different references. Google applies contact details and photos in separate
requests. If a photo copy fails, preview the merge again to check which details
were already applied before retrying.

**Advanced Operations - Data Quality:**
```bash
gwork contacts find-missing-names             # Find incomplete entries
gwork contacts analyze-generic-names          # Find suspicious names
gwork contacts analyze-imported               # Find imported/stale contacts
```

**Advanced Operations - Marketing Detection:**
```bash
gwork contacts detect-marketing --format json # Find candidates and their resource IDs
gwork contacts delete <reviewed-id> --confirm
```

Marketing detection reports candidates for review. Delete specific contact IDs
after checking each card.

### Drive (Google Drive) - 10 Commands

> **Note:** Drive support was added in gwork **v0.3.0**. If `gwork drive` is not available, upgrade with `npm i -g gwork@latest`.

**List & Search:**
```bash
gwork drive list                             # List recent files
gwork drive list --max-results 25            # List 25 files
gwork drive list --folder <folderId>         # List files in a folder
gwork drive search "quarterly report"        # Search files by name
gwork drive get <fileId>                     # Get file metadata
```

**File Operations:**
```bash
gwork drive download <fileId>                        # Download to current directory
gwork drive download <fileId> --output ./report.pdf  # Download to specific path
gwork drive upload ./report.pdf                      # Upload a file
gwork drive upload ./report.pdf --name "Q4 Report"   # Upload with custom name
gwork drive upload ./report.pdf --folder <folderId>  # Upload to a folder
gwork drive delete <fileId> --confirm                # Delete a file
```

**Folders & Organization:**
```bash
gwork drive mkdir "Projects"                     # Create a folder
gwork drive mkdir "Docs" --folder <parentId>     # Create nested folder
gwork drive move <fileId> <folderId>             # Move file to folder
```

**Sharing & Storage:**
```bash
gwork drive share <fileId>                   # View sharing permissions
gwork drive stats                            # Show Drive storage usage
```

### Accounts

```bash
gwork accounts                               # List configured Google accounts
```

## Publishing

To publish to npm:

```bash
bun run build
npm publish
```

The `prepublishOnly` script will automatically build before publishing.
