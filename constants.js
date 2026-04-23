// Shared constants for chunking + embedding.
//
// Previously duplicated across ai.js and pricing.js with a "re-declared here to
// avoid a circular import" note. Both files now import from this module.

// Chunking — chunkText() in ai.js and countChunks() in pricing.js must agree.
const CHUNK_SIZE = 1600;      // chars per chunk (~400 tokens)
const CHUNK_OVERLAP = 200;    // chars of overlap between chunks

// Max characters passed to the embedding model. ~1500 tokens. The real cap on
// text-embedding-004 is 2048 tokens; this leaves a safety margin.
const EMBED_MAX_CHARS = 6000;

module.exports = { CHUNK_SIZE, CHUNK_OVERLAP, EMBED_MAX_CHARS };
