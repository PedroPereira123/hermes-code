# Hermes outside sources

Hermes can point to notes that live in a vault it does not own. This page holds the decisions behind that boundary. The [reader](../../apps/server/src/hermes/hermesSourceReader.ts) and the [domain rules](../../packages/hermes-core/src/sources.ts) hold the details.

## Hermes refers to a file and never copies it

The vault stays the only place where the content lives. Hermes records where a file is, its digest, and when it was seen, so a person can tell whether the note changed since. A copy would become a second truth, and it would carry private text into backups, events, and briefings. For the same reason, no part of Hermes writes to a vault or talks to a notes service.

A file that disappears keeps its last known digest and date, but it is shown as an omission. An old record must never read as a current one, and a silent gap would look like "there was nothing there".

Each read is a record of its own that nothing changes later, and it names the read before it. Keeping only the newest digest would leave earlier events pointing to something that no record can explain. For the same reason, a live restore never removes a read. It only adds the ones that the backup has and the project lost. Deleting a project is the one act that removes them, together with all its other records. Only the events of a deleted project stay.

## An authorization belongs to a person and ends for good

A session names a vault and a scope inside it, but never a folder on disk. Only the operator of the server chooses the folder that holds the vaults, through `HERMES_SYNTHETIC_SOURCES_ROOT`. Without it, every source is unavailable.

A revoked source never comes back. To use it again, a person authorizes it again, which leaves both decisions in the history. A backup can be older than a revocation, so a restore suspends every source it brings back instead of trusting the state in the file. An offline restore does this on the copy, before the copy takes the live path, because a crash between the two steps would bring the authorization back.

## Only synthetic vaults can be read

A vault needs a marker file that says it is synthetic. This is a deliberate stop, not a check of the content: real notes stay out until the database, its journal, and its backups are all encrypted at rest. Do not remove the marker to make a real vault work. That needs its own decision about real data.

## Traps

- The read happens before the write transaction, because reading files inside it would hold the only writer. The write checks the authorization and the revision again, so a source revoked in between is not updated.
- A link, a junction, or a second name for a file can lead out of the scope, even when its path looks right. The reader compares the path with where it really leads, before and after it reads.
- Node cannot open a file relative to an open folder, so a folder can be swapped during a read. The reader takes the state of every folder before it uses it and compares it at the end. A folder that changed in any way loses all that was found in it. So a vault that is being edited can come back as "changed during the read", and the answer is to check it again. The folders above the configured one are trusted, because only the operator chooses them.
- "Not found" means that a complete list of the folder no longer had the name. A limit, or a disk that fails, says so instead, because nobody knows what is there.
- A name that holds a secret, or that could forge a line, is replaced by one fixed text. Several such names share that text, so an omission carries a count.
- A file that seems to hold a credential is left out without its digest. The digest of a short secret can confirm a guess.
- An observed file is not evidence that work was done or accepted.
