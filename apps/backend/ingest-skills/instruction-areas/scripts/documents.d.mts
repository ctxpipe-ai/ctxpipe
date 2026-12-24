// The exports of documents.mjs that the host uses: the base of a push run
// asks whether a changed path is a practice document (`ingestChanges` in
// src/domain/ingestion/ingest-since.ts, CTX-1101).

/**
 * The class of a tracked path, or null when the path is not a practice
 * document. `readmeFolders` are the folders whose README is a document.
 */
export function documentClass(
  path: string,
  readmeFolders: ReadonlySet<string>,
): string | null
