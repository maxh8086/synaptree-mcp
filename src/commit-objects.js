// Commit object reads for check_overlap, shared by the symbol pass and the import-order pass. Read-only: one
// `git ls-tree -r -l -z <sha>` per commit gives every path's mode and size, and at most one `git cat-file blob`
// per commit and path gives its bytes. Commit objects only, never the work tree. A deadline result is never kept.

// Blob text kept for one call. Past this budget a blob is read again rather than held in memory.
const RETAINED_TEXT_CHARS = 64_000_000;

// Lines of `git ls-tree -r -l -z`: "<mode> <type> <sha> <size>\t<path>", size '-' for a submodule. Blobs and gitlinks only.
export function parseListing(stdout) {
  const files = new Map();
  for (const record of stdout.split('\0')) {
    const m = /^(\d{6}) \w+ [0-9a-f]+ +(\S+)\t([\s\S]*)$/.exec(record);
    if (m) files.set(m[3], { mode: m[1], size: m[2] === '-' ? null : Number(m[2]) });
  }
  return files;
}

// ctx: run (the git runner), root, deadline (epoch ms), maxBlobBytes and gitTimeoutMs. One instance per check_overlap call.
// blobOf returns { status, text? }. Statuses: ok (text), missing (path not in the commit), not_regular (mode 120000),
// submodule (mode 160000), too_large, read_failed, binary (NUL byte) or deadline. Callers map them to their own reasons.
export function createCommitObjects({ run, root, deadline, maxBlobBytes, gitTimeoutMs }) {
  const listings = new Map();
  const blobs = new Map();
  let retained = 0;
  const late = () => Date.now() >= deadline;
  const timeout = () => Math.min(gitTimeoutMs, Math.max(1000, deadline - Date.now()));

  // File set, modes and sizes of one commit. null when git cannot list it (kept) or the deadline passed (not kept).
  async function listingOf(sha) {
    if (listings.has(sha)) return listings.get(sha);
    if (late()) return null;
    const res = await run(root, ['ls-tree', '-r', '-l', '-z', sha], { timeout: timeout() });
    const list = res.code === 0 ? parseListing(res.stdout) : null;
    listings.set(sha, list);
    return list;
  }

  async function readBlob(rev, file) {
    if (late()) return { status: 'deadline' };
    const listing = await listingOf(rev);
    if (!listing) return { status: late() ? 'deadline' : 'read_failed' };
    const entry = listing.get(file);
    if (!entry) return { status: 'missing' };
    if (entry.mode === '120000') return { status: 'not_regular' };
    if (entry.mode === '160000') return { status: 'submodule' };
    if (late()) return { status: 'deadline' };
    if (entry.size > maxBlobBytes) return { status: 'too_large' };
    if (late()) return { status: 'deadline' };
    const blob = await run(root, ['cat-file', 'blob', `${rev}:${file}`], { timeout: timeout() });
    if (blob.code !== 0) return { status: 'read_failed' };
    if (blob.stdout.includes('\0')) return { status: 'binary' };
    if (late()) return { status: 'deadline' };
    return { status: 'ok', text: blob.stdout };
  }

  async function blobOf(rev, file) {
    const key = `${rev}\0${file}`;
    if (blobs.has(key)) return blobs.get(key);
    const out = await readBlob(rev, file);
    if (out.status === 'deadline') return out;
    if (out.status === 'ok') {
      if (retained + out.text.length > RETAINED_TEXT_CHARS) return out;
      retained += out.text.length;
    }
    blobs.set(key, out);
    return out;
  }

  return { listingOf, blobOf };
}
