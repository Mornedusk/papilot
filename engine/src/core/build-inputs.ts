import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { type Project } from "./config.ts";
import { type Repo } from "./git.ts";
import { sourceInputKey, sourceInputs, structuralSource } from "./tex-source.ts";

const pdflatexFigures = [".pdf", ".png", ".jpg", ".mps", ".jpeg", ".eps"];
const xelatexFigures = [".pdf", ".png", ".jpg", ".jpeg", ".bmp", ".ps", ".eps", ".mps"];
const figures = [".pdf", ".png", ".jpg", ".jpeg", ".eps", ".ps", ".svg", ".webp", ".tif", ".tiff", ".bmp", ".gif", ".mps"];
const assetSuffixes = new Set([...figures, ".bib", ".csv", ".tsv", ".dat"]);
const inferredFigures = (engine: Project["engine"]) => engine === "xelatex" ? xelatexFigures : pdflatexFigures;
// Bound borrowed ignored inputs so accidental multi-hundred-MB datasets are not
// hashed into .git/objects, while leaving ample headroom for figures and tables.
const MAX_INPUT_BYTES = 64n * 1024n * 1024n;
const MAX_TOTAL_INPUT_BYTES = 256n * 1024n * 1024n;
const graphics = /\\(?:includegraphics|includepdf)\*?(?:\s*\[[^\]]*\])*\s*\{([^{}]+)\}/g;
const graphicPaths = /\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g;
const bibPaths = /\\bibliography\s*\{([^{}]+)\}/g;
const packages = /\\(usepackage|RequirePackage|documentclass)(?:\s*\[[^\]]*\])?\s*\{([^{}]+)\}/g;

function localName(directory: string, value: string) {
  const name = value.trim();
  if (!name || /[\\:#\r\n\0]/.test(name) || path.posix.isAbsolute(name)) return null;
  const file = path.posix.join(directory, name);
  return file === ".." || file.startsWith("../") || file.split("/").some(part => part.toLowerCase() === ".git") ? null : file;
}

function remember<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>, size = 32) {
  const existing = cache.get(key);
  cache.delete(key);
  const pending = existing ?? create();
  cache.set(key, pending);
  if (cache.size > size) cache.delete(cache.keys().next().value!);
  if (!existing) void pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

// Skip balanced prose arguments in the generic filename scan. Explicit
// graphics inside captions are handled separately on the original source.
function withoutProse(source: string) {
  const commands = /\\(caption|footnote|texttt|path|url|nolinkurl|href|bibliography|emph|textbf|textit|textsf|textrm|textsc|textsl|textnormal|textmd|textup|underline|label|ref|eqref|pageref|autoref|nameref|cref|Cref|vref|cite|citep|citet|citealp|citealt|citeauthor|citeyear|citeyearpar|autocite|textcite|parencite|footcite|fullcite|nocite)\*?(?:\s*\[[^\]]*\])*\s*(?=\{)/g;
  let result = "", start = 0;
  for (let match; (match = commands.exec(source));) {
    result += source.slice(start, match.index) + " ";
    let end = commands.lastIndex;
    for (let remaining = match[1] === "href" ? 2 : 1; remaining; remaining--) {
      while (/\s/.test(source[end] ?? "")) end++;
      if (source[end] !== "{") break;
      let depth = 1;
      while (++end < source.length && depth) {
        if (source[end] === "\\") end++;
        else if (source[end] === "{") depth++;
        else if (source[end] === "}") depth--;
      }
    }
    start = commands.lastIndex = end;
  }
  return result + source.slice(start);
}

const references = new Map<string, ReturnType<typeof candidates>>();
const augmented = new Map<string, Promise<string>>();
const blobs = new Map<string, Promise<string | null>>();

// Only visit sources reachable from this root, including imported files and
// project-local styles. Literal filenames can also be arguments to a custom
// command such as \panelimage, so discovery cannot key solely on graphicx.
async function candidates(repo: Repo, rev: string, project: Project) {
  const { main, doc_dir: doc, source_dir: scope } = project;
  const entries = await repo.entriesAsync(rev, scope, true);
  const ignoreCase = await repo.textAsync(["config", "--bool", "core.ignorecase"], { check: false }) === "true";
  const pathKey = (file: string) => ignoreCase ? file.toLowerCase() : file;
  const names = new Set(entries.map(entry => pathKey(entry.file)));
  const directories = new Set<string>();
  for (const name of names) for (let dir = path.posix.dirname(name); dir !== "." && !directories.has(dir); dir = path.posix.dirname(dir)) directories.add(dir);
  const canAdd = (file: string) => {
    file = pathKey(file);
    if (names.has(file) || directories.has(file)) return false;
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) if (names.has(dir)) return false;
    return true;
  };
  const sourceFiles = entries.filter(entry => /^100/.test(entry.mode) && /\.(tex|ltx|sty|cls)$/i.test(entry.file)).map(entry => entry.file);
  const sources = new Set(sourceFiles);
  const sourceByKey = new Map<string, string>();
  for (const file of sourceFiles) if (!sourceByKey.has(pathKey(file))) sourceByKey.set(pathKey(file), file);
  const resolveSource = (file: string) => sources.has(file) ? file : sourceByKey.get(pathKey(file));
  const read = (file: string) => resolveSource(file) ? "" : null;
  const seen = new Set<string>(), seenAssets = new Set<string>(), extraDirs = new Set<string>();
  const pendingAssets: { name: string; dirs: readonly string[]; inferFigure?: boolean }[] = [];
  let queue: { file: string; importDirs: readonly string[] }[] = [{ file: main, importDirs: [] }];
  while (queue.length) {
    const batch: { file: string; importDirs: readonly string[] }[] = [];
    for (const { file, importDirs } of queue) {
      const resolved = resolveSource(file);
      if (!resolved) continue;
      const key = sourceInputKey(resolved, importDirs);
      if (seen.has(key)) continue;
      seen.add(key);
      batch.push({ file: resolved, importDirs });
    }
    queue = [];
    if (!batch.length) break;
    const blobs = await repo.blobsAsync(rev, batch.map(input => input.file));
    for (const { file, importDirs } of batch) {
      const data = blobs[file];
      if (!data) continue;
      const source = structuralSource(data.toString()), dirs = [...importDirs, doc];
      queue.push(...sourceInputs(source, main, read, importDirs));
      for (const match of source.matchAll(packages)) for (const name of match[2].split(",")) {
        const suffix = match[1] === "documentclass" ? ".cls" : ".sty";
        const input = localName(doc, name.trim().endsWith(suffix) ? name : name.trim() + suffix);
        if (input) queue.push({ file: input, importDirs });
      }
      for (const match of source.matchAll(graphicPaths)) for (const item of match[1].matchAll(/\{([^{}]*)\}/g)) {
        for (const base of dirs) {
          const folder = localName(base, item[1]);
          if (folder) extraDirs.add(folder);
        }
      }
      const assets = withoutProse(source);
      for (const match of assets.matchAll(/\{([^{}\\\r\n]+)\}/g)) {
        const name = match[1].trim();
        if (assetSuffixes.has(path.posix.extname(name).toLowerCase())) pendingAssets.push({ name, dirs });
      }
      for (const match of source.matchAll(graphics)) {
        const name = match[1].trim();
        pendingAssets.push({ name, dirs, inferFigure: !figures.includes(path.posix.extname(name).toLowerCase()) });
      }
      for (const match of source.matchAll(bibPaths)) for (const value of match[1].split(",")) {
        const name = value.trim();
        if (name) pendingAssets.push({ name: /\.bib$/i.test(name) ? name : name + ".bib", dirs });
      }
    }
  }
  const inferred = inferredFigures(project.engine);
  for (const { name, dirs, inferFigure } of pendingAssets) {
    const searchDirs = [...new Set([...dirs, ...extraDirs])];
    if (inferFigure) {
      let tracked = false;
      // Match graphicx (\Ginclude@graphics): check each driver extension across
      // all search directories before trying lower-precedence extensions, and
      // stop once a tracked candidate would win. Non-inferred formats such as
      // tracked .svg never suppress .pdf.
      for (const suffix of inferred) {
        for (const dir of searchDirs) {
          const base = localName(dir, name);
          if (!base || (scope && !base.startsWith(scope + "/"))) continue;
          const file = base + suffix;
          if (names.has(pathKey(file))) { tracked = true; break; }
          if (canAdd(file)) seenAssets.add(file);
        }
        if (tracked) break;
      }
    } else {
      for (const dir of searchDirs) {
        const file = localName(dir, name);
        if (!file || (scope && !file.startsWith(scope + "/"))) continue;
        if (canAdd(file)) seenAssets.add(file);
      }
    }
  }
  return { paths: [...seenAssets], ignoreCase, pathKey };
}

const stampOf = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
const unreadable = (error: unknown) =>
  ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

async function localInputs(repo: Repo, paths: string[], ignoreCase: boolean, canonical = false) {
  const root = await fs.promises.realpath(repo.root);
  const checkedDirs = new Map<string, Promise<boolean>>();
  const safeDir = (directory: string) => {
    let pending = checkedDirs.get(directory);
    if (!pending) {
      pending = fs.promises.lstat(directory).then(
        stat => stat.isDirectory() && !stat.isSymbolicLink(),
        error => unreadable(error) ? false : Promise.reject(error),
      );
      checkedDirs.set(directory, pending);
    }
    return pending;
  };
  const inspect = async (file: string) => {
    const parts = file.split("/");
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      if (!(await safeDir(current))) return null;
    }
    const target = path.resolve(root, file);
    try {
      const info = await fs.promises.lstat(target, { bigint: true });
      if (!info.isFile() || info.size > MAX_INPUT_BYTES) return null;
      const real = await fs.promises.realpath(target);
      const relTarget = path.relative(root, target), relReal = path.relative(root, real);
      if (!relReal || relReal === ".." || relReal.startsWith(".." + path.sep) || path.isAbsolute(relReal)) return null;
      // Do not follow even an in-tree link or Windows junction for extra files.
      if (relReal !== relTarget && !(ignoreCase && relReal.toLowerCase() === relTarget.toLowerCase())) return null;
      const realFile = relReal.split(path.sep).join("/");
      return { file, realFile, target: real, stamp: stampOf(info), size: info.size };
    } catch (error) {
      if (unreadable(error)) return null;
      throw error;
    }
  };
  const probed = [];
  for (let at = 0; at < paths.length; at += 8) {
    const batch = await Promise.all(paths.slice(at, at + 8).map(inspect));
    for (const input of batch) if (input) probed.push(input);
  }
  if (!probed.length) return [];
  const pathKey = (file: string) => ignoreCase ? file.toLowerCase() : file;
  const chosen = new Map<string, (typeof probed)[number]>();
  for (const input of probed) {
    const name = canonical ? input.realFile : input.file;
    const key = pathKey(name);
    const existing = chosen.get(key);
    if (!existing || (input.file === input.realFile && existing.file !== existing.realFile)) {
      chosen.set(key, { ...input, file: name });
    }
  }
  const unique = [...chosen.values()].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  // A file tracked in the author checkout but absent from this revision must
  // stay absent. Only borrow inputs that Git deliberately ignored.
  const ignored = await repo.ignoredFiles([...new Set(unique.map(input => input.realFile))]);
  const kept = [];
  let total = 0n;
  for (const input of unique) {
    if (!ignored.has(input.realFile)) continue;
    if (total + input.size > MAX_TOTAL_INPUT_BYTES) continue;
    total += input.size;
    kept.push(input);
  }
  return kept;
}

async function assetObjects(repo: Repo, paths: string[], ignoreCase: boolean, canonical = false) {
  const inputs = await localInputs(repo, paths, ignoreCase, canonical), entries: [string, string][] = [];
  for (let at = 0; at < inputs.length; at += 8) {
    await Promise.all(inputs.slice(at, at + 8).map(async ({ file, target, stamp }) => {
      const key = JSON.stringify([repo.root, target, stamp]);
      const oid = await remember(blobs, key, async () => {
        const safeOpen = process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
        const handle = await fs.promises.open(target, fs.constants.O_RDONLY | safeOpen).catch(error => {
          if (unreadable(error)) return null;
          throw error;
        });
        if (!handle) return null;
        try {
          const info = await handle.stat({ bigint: true });
          if (!info.isFile() || info.size > MAX_INPUT_BYTES || stampOf(info) !== stamp) return null;
          const oid = await repo.hashBuildInput(handle.fd);
          return stampOf(await handle.stat({ bigint: true })) === stamp ? oid : null;
        } finally { await handle.close(); }
      }, 1024);
      if (oid) entries.push([file, oid]);
      else blobs.delete(key);
    }));
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

const stableRevision = (repo: Repo, revision: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ? Promise.resolve(revision) : repo.treeIdAsync(revision);
const pathsOf = (project: Project, repo: Repo, rev: string) => remember(references,
  JSON.stringify([repo.root, rev, project.main, project.source_dir, project.engine]), () => candidates(repo, rev, project));

async function compose(repo: Repo, parent: string | null, objects: Record<string, string>, reload?: () => Promise<Record<string, string>>) {
  if (!Object.keys(objects).length) return parent ?? undefined;
  const key = JSON.stringify([repo.root, parent, objects]);
  try {
    const existing = augmented.get(key);
    if (existing) {
      const tree = await existing;
      if (await repo.textAsync(["cat-file", "-t", tree], { check: false }) === "tree") return tree;
      if (augmented.get(key) === existing) augmented.delete(key);
      if (reload) {
        blobs.clear();
        return compose(repo, parent, await reload());
      }
    }
    return await remember(augmented, key, () => repo.buildInputTree(parent, objects));
  }
  catch (failure) {
    if (!reload) throw failure;
    // With a new source revision there may be no cached tree to check, even
    // though Git pruned a previously cached asset object. Refresh once.
    augmented.delete(key);
    blobs.clear();
    return compose(repo, parent, await reload());
  }
}

/** Freeze the same local figure bytes for both sides and for later previews. */
export async function freezeBuildInputs(project: Project, repo: Repo, revisions: string[]) {
  if (project.format !== "latex") return undefined;
  const lists = await Promise.all([...new Set(revisions)].map(async rev => pathsOf(project, repo, await stableRevision(repo, rev))));
  const ignoreCase = lists.some(list => list.ignoreCase);
  const paths = [...new Set(lists.flatMap(list => list.paths))];
  if (!paths.length) return undefined;
  const assets = await assetObjects(repo, paths, ignoreCase, true);
  return compose(repo, null, assets, () => assetObjects(repo, paths, ignoreCase, true));
}

/** Add only literal dependencies to a compiler-only revision, without moving
 *  the author's index or branches. New builds rehash only changed assets. */
export async function buildInputTree(project: Project, repo: Repo, revision: string, frozen?: string) {
  if (project.format !== "latex") return revision;
  const rev = await stableRevision(repo, revision), { paths, ignoreCase, pathKey } = await pathsOf(project, repo, rev);
  if (!paths.length) return rev;
  let assets: Record<string, string>;
  if (frozen) {
    const frozenEntries = await repo.entriesAsync(frozen, project.source_dir);
    const byName = new Map(frozenEntries.map(entry => [pathKey(entry.file), entry]));
    const selected = new Map<string, [string, string]>();
    for (const file of paths) {
      const key = pathKey(file), entry = byName.get(key);
      if (!entry) continue;
      const existing = selected.get(key);
      if (!existing || (file === entry.file && existing[0] !== entry.file)) selected.set(key, [file, entry.oid]);
    }
    assets = Object.fromEntries([...selected.values()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  } else assets = await assetObjects(repo, paths, ignoreCase);
  return await compose(repo, rev, assets, frozen ? undefined : () => assetObjects(repo, paths, ignoreCase)) ?? rev;
}
